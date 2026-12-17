import {
  DeskRoster,
  type EnvironmentId,
  type ModelSelection,
  type OrchestrationV2Actor,
  type OrchestrationV2CreationSource,
  type ProjectId,
  type ThreadId,
} from "@t3tools/contracts";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Schema from "effect/Schema";
import * as SqlClient from "effect/sql/SqlClient";

import { workspaceKey } from "./Delivery.ts";
import {
  decodeHandoffEvent,
  DEFAULT_RELAY_CAP,
  encodeHandoffEvent,
  handoffDeliveryMessageId,
  handoffEventId,
  type HandoffKind,
  wake,
} from "./Handoff.ts";
import * as TeamStore from "./TeamStore.ts";
import * as ThreadBridge from "./ThreadBridge.ts";

/** A directed handoff, resolved server-side: the caller is the bound member thread, never tool input. */
export type TeamRelaySendInput = {
  readonly environmentId: EnvironmentId;
  readonly projectId: ProjectId;
  readonly callerThreadId: ThreadId;
  readonly modelSelection: ModelSelection;
  readonly branch: string | null;
  readonly worktreePath: string | null;
  readonly createdBy: OrchestrationV2Actor;
  readonly creationSource: OrchestrationV2CreationSource;
  readonly kind: HandoffKind;
  readonly targetMemberId: string;
  readonly text: string;
  readonly replyTo: string | null;
  readonly clientRequestId: string;
};

export const TeamRelayReceiptSchema = Schema.Struct({
  eventId: Schema.String,
  messageId: Schema.NullOr(Schema.String),
  runId: Schema.NullOr(Schema.String),
  kind: Schema.Literals(["mention", "ready", "review", "progress"]),
  depth: Schema.Int,
  targetMemberId: Schema.String,
  /** True only when a delivery row reached a sent/uncertain state; never a recomputed claim. */
  delivered: Schema.Boolean,
  /** The auto-relay chain reached its cap; the user must intervene before it continues. */
  paused: Schema.Boolean,
});
export type TeamRelayReceipt = typeof TeamRelayReceiptSchema.Type;

export class TeamRelayCallerNotMemberError extends Schema.TaggedError<TeamRelayCallerNotMemberError>()(
  "TeamRelayCallerNotMemberError",
  { workspace: Schema.String, threadId: Schema.String },
) {
  override get message(): string {
    return `The calling thread is not bound to a team member in workspace ${this.workspace}.`;
  }
}

export class TeamRelayCrossWorkspaceError extends Schema.TaggedError<TeamRelayCrossWorkspaceError>()(
  "TeamRelayCrossWorkspaceError",
  { workspace: Schema.String, boundWorkspace: Schema.String },
) {
  override get message(): string {
    return `The calling thread is bound to workspace ${this.boundWorkspace}, not ${this.workspace}.`;
  }
}

export class TeamRelayTargetNotMemberError extends Schema.TaggedError<TeamRelayTargetNotMemberError>()(
  "TeamRelayTargetNotMemberError",
  { workspace: Schema.String, member: Schema.String },
) {
  override get message(): string {
    return `Member ${this.member} is not in workspace ${this.workspace}.`;
  }
}

export class TeamRelayCrossRoomError extends Schema.TaggedError<TeamRelayCrossRoomError>()(
  "TeamRelayCrossRoomError",
  { workspace: Schema.String, room: Schema.String, member: Schema.String },
) {
  override get message(): string {
    return `Member ${this.member} is not in room ${this.room} of workspace ${this.workspace}.`;
  }
}

export class TeamRelayNotConfiguredError extends Schema.TaggedError<TeamRelayNotConfiguredError>()(
  "TeamRelayNotConfiguredError",
  { workspace: Schema.String },
) {
  override get message(): string {
    return `Workspace ${this.workspace} has no confirmed team.`;
  }
}

export class TeamRelayConflictError extends Schema.TaggedError<TeamRelayConflictError>()(
  "TeamRelayConflictError",
  { workspace: Schema.String, room: Schema.String, id: Schema.String },
) {
  override get message(): string {
    return `Team handoff ${this.id} in room ${this.room} was already recorded with a different body.`;
  }
}

export type TeamRelayError =
  | TeamRelayCallerNotMemberError
  | TeamRelayCrossWorkspaceError
  | TeamRelayTargetNotMemberError
  | TeamRelayCrossRoomError
  | TeamRelayNotConfiguredError
  | TeamRelayConflictError
  | TeamStore.TeamStoreError
  | ThreadBridge.ThreadBridgeError;

/** The server-side auto-relay cap; reaching it pauses the chain instead of looping. */
export class TeamRelayConfig extends Context.Service<TeamRelayConfig, { readonly cap: number }>()(
  "t3/team/TeamRelay/TeamRelayConfig",
) {}
export const defaultConfigLayer = Layer.succeed(TeamRelayConfig, { cap: DEFAULT_RELAY_CAP });

export class TeamRelay extends Context.Service<
  TeamRelay,
  {
    readonly send: (input: TeamRelaySendInput) => Effect.Effect<TeamRelayReceipt, TeamRelayError>;
    /** A user-turn boundary (C12) restarts the room's auto-relay chain at depth 0. */
    readonly reset: (scope: TeamStore.TeamScope) => Effect.Effect<void, TeamStore.TeamStoreError>;
  }
>()("t3/team/TeamRelay") {}

/** Roster member ids; an invalid or missing roster admits no one. */
const decodeRoster = Schema.decodeUnknownSync(DeskRoster);
const decodeMemberIds = (raw: string | null): readonly string[] => {
  if (raw === null) return [];
  try {
    return decodeRoster(JSON.parse(raw)).members.map((member) => member.id);
  } catch {
    return [];
  }
};

const WAKING_KINDS: ReadonlySet<HandoffKind> = new Set(["mention", "ready", "review"]);

const make = Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;
  const store = yield* TeamStore.TeamStore;
  const bridge = yield* ThreadBridge.ThreadBridge;
  const { cap } = yield* TeamRelayConfig;

  const resolveSender = Effect.fn("TeamRelay.resolveSender")(function* (
    workspace: string,
    callerThreadId: ThreadId,
  ) {
    const rows = yield* sql<{
      readonly workspace: string;
      readonly room: string;
      readonly member: string;
    }>`
      SELECT workspace, room, member FROM yc_binding WHERE thread = ${callerThreadId}`;
    const caller = rows[0];
    if (caller === undefined) {
      return yield* new TeamRelayCallerNotMemberError({
        workspace,
        threadId: callerThreadId,
      });
    }
    if (caller.workspace !== workspace) {
      return yield* new TeamRelayCrossWorkspaceError({
        workspace,
        boundWorkspace: caller.workspace,
      });
    }
    return { workspace, room: caller.room, member: caller.member };
  });

  /** The parent's depth, or -1 when replyTo is absent, cross-room, forged, or not a handoff event. */
  const validParentDepth = Effect.fn("TeamRelay.validParentDepth")(function* (
    scope: TeamStore.TeamScope,
    replyTo: string,
  ) {
    const rows = yield* sql<{ readonly body: string }>`
      SELECT body FROM yc_event
      WHERE workspace = ${scope.workspace} AND room = ${scope.room} AND id = ${replyTo}`;
    const decoded = rows[0] === undefined ? null : decodeHandoffEvent(rows[0].body);
    return decoded === null ? -1 : decoded.depth;
  });

  /** Room-wide monotonic chain counter, incremented only by waking handoffs, never by progress. */
  const bumpChain = (scope: TeamStore.TeamScope) =>
    sql<{ readonly depth: number }>`
      INSERT INTO yc_relay (workspace, room, depth) VALUES (${scope.workspace}, ${scope.room}, 0)
      ON CONFLICT(workspace, room) DO UPDATE SET depth = yc_relay.depth + 1
      RETURNING depth`;

  const resetChain = Effect.fn("TeamRelay.reset")(function* (scope: TeamStore.TeamScope) {
    yield* sql`DELETE FROM yc_relay WHERE workspace = ${scope.workspace} AND room = ${scope.room}`;
  });

  const send = Effect.fn("TeamRelay.send")(function* (input: TeamRelaySendInput) {
    const workspace = workspaceKey(input.environmentId, input.projectId);
    const caller = yield* resolveSender(workspace, input.callerThreadId);
    const scope: TeamStore.TeamScope = { workspace, room: caller.room };

    // Target must be a confirmed roster member; never admit a shadow id from tool input.
    const record = yield* store.setup(workspace);
    if (record === undefined || record.mode !== "team") {
      return yield* new TeamRelayNotConfiguredError({ workspace });
    }
    if (!decodeMemberIds(record.roster).includes(input.targetMemberId)) {
      return yield* new TeamRelayTargetNotMemberError({
        workspace,
        member: input.targetMemberId,
      });
    }
    // A member bound to a room other than the caller's (and not to the caller's) is a cross-room send.
    const targetRooms = yield* sql<{ readonly room: string }>`
      SELECT room FROM yc_binding WHERE workspace = ${workspace} AND member = ${input.targetMemberId}`;
    if (targetRooms.length > 0 && !targetRooms.some((row) => row.room === caller.room)) {
      return yield* new TeamRelayCrossRoomError({
        workspace,
        room: caller.room,
        member: input.targetMemberId,
      });
    }

    const waking = WAKING_KINDS.has(input.kind);
    const eventId = handoffEventId(input.clientRequestId);

    // Idempotent by clientRequestId: a replay keeps the stored depth and reuses the stored outcome;
    // a different action body conflicts.
    const existing = yield* sql<{ readonly body: string }>`
      SELECT body FROM yc_event
      WHERE workspace = ${workspace} AND room = ${caller.room} AND id = ${eventId}`;
    const stored = existing.length === 0 ? null : decodeHandoffEvent(existing[0]!.body);
    if (
      stored !== null &&
      (stored.kind !== input.kind ||
        stored.target !== input.targetMemberId ||
        stored.sender !== caller.member ||
        stored.text !== input.text ||
        stored.replyTo !== (input.replyTo ?? null))
    ) {
      return yield* new TeamRelayConflictError({
        workspace,
        room: caller.room,
        id: eventId,
      });
    }

    let depth: number;
    if (stored !== null) {
      depth = stored.depth;
    } else {
      // Server chain is replyTo-independent: omitting or forging replyTo cannot lower depth.
      const parentDepth =
        waking && input.replyTo !== null ? yield* validParentDepth(scope, input.replyTo) : -1;
      const chain = waking ? (yield* bumpChain(scope))[0]!.depth : 0;
      depth = waking ? Math.max(parentDepth + 1, chain) : 0;
      yield* store.postEvent(
        scope,
        eventId,
        encodeHandoffEvent({
          type: "handoff",
          kind: input.kind,
          target: input.targetMemberId,
          sender: caller.member,
          text: input.text,
          replyTo: input.replyTo,
          depth,
        }),
      );
    }

    const delivers = wake(input.kind, depth, cap, false);
    const deliveryMessageId = handoffDeliveryMessageId(input.clientRequestId);
    if (delivers) {
      // ThreadBridge.deliver is idempotent: a replay of a sent delivery returns "replayed" without
      // a second send; a replay of a failed first attempt re-attempts and heals it.
      yield* bridge.deliver({
        environmentId: input.environmentId,
        workspace,
        room: caller.room,
        message: deliveryMessageId,
        text: input.text,
        member: input.targetMemberId,
        attempt: 1,
        projectId: input.projectId,
        modelSelection: input.modelSelection,
        branch: input.branch,
        worktreePath: input.worktreePath,
        createdBy: input.createdBy,
        creationSource: input.creationSource,
      });
    }

    // Truthful receipt: delivered only when a delivery row actually reached sent/uncertain.
    let delivered = false;
    let runId: string | null = null;
    if (delivers) {
      const key: TeamStore.Attempt = {
        workspace,
        room: caller.room,
        message: deliveryMessageId,
        member: input.targetMemberId,
        attempt: 1,
        revision: 0,
      };
      const state = yield* store.deliveryState(key);
      delivered = state !== undefined && (state.state === "sent" || state.state === "uncertain");
      runId = state?.run ?? null;
    }

    return {
      eventId,
      messageId: delivers ? deliveryMessageId : null,
      runId,
      kind: input.kind,
      depth,
      targetMemberId: input.targetMemberId,
      delivered,
      paused: input.kind !== "progress" && !delivers,
    } satisfies TeamRelayReceipt;
  });

  return TeamRelay.of({ send, reset: resetChain });
});

export const layer = Layer.effect(TeamRelay, make);
