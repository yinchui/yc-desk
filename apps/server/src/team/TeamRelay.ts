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
  kind: Schema.Literals(["mention", "ready", "review", "progress"]),
  depth: Schema.Int,
  targetMemberId: Schema.String,
  /** A wake delivery was dispatched to the target's dedicated thread. */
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
  { readonly send: (input: TeamRelaySendInput) => Effect.Effect<TeamRelayReceipt, TeamRelayError> }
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

  const resolveDepth = Effect.fn("TeamRelay.resolveDepth")(function* (
    scope: TeamStore.TeamScope,
    replyTo: string | null,
  ) {
    if (replyTo === null) return 0;
    const rows = yield* sql<{ readonly body: string }>`
      SELECT body FROM yc_event
      WHERE workspace = ${scope.workspace} AND room = ${scope.room} AND id = ${replyTo}`;
    const decoded = rows[0] === undefined ? null : decodeHandoffEvent(rows[0].body);
    return decoded === null ? 0 : decoded.depth + 1;
  });

  const receipt = (
    input: TeamRelaySendInput,
    depth: number,
    clientRequestId: string,
  ): TeamRelayReceipt => {
    const delivers = wake(input.kind, depth, cap, false);
    const paused = input.kind !== "progress" && !delivers;
    return {
      eventId: handoffEventId(clientRequestId),
      messageId: delivers ? handoffDeliveryMessageId(clientRequestId) : null,
      kind: input.kind,
      depth,
      targetMemberId: input.targetMemberId,
      delivered: delivers,
      paused,
    };
  };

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

    const depth = yield* resolveDepth(scope, input.replyTo);
    const eventId = handoffEventId(input.clientRequestId);
    const body = encodeHandoffEvent({
      type: "handoff",
      kind: input.kind,
      target: input.targetMemberId,
      sender: caller.member,
      text: input.text,
      replyTo: input.replyTo,
      depth,
    });

    // Idempotent by clientRequestId: a replay returns the original receipt, a different body conflicts.
    const existing = yield* sql<{ readonly body: string }>`
      SELECT body FROM yc_event
      WHERE workspace = ${workspace} AND room = ${caller.room} AND id = ${eventId}`;
    const seen = existing.length > 0;
    if (seen && existing[0]!.body !== body) {
      return yield* new TeamRelayConflictError({
        workspace,
        room: caller.room,
        id: eventId,
      });
    }
    if (!seen) yield* store.postEvent(scope, eventId, body);

    // Only mention/ready/review wake the target; progress is display-only and never delivers.
    // `seen` blocks a re-delivery of an already-recorded action.
    if (wake(input.kind, depth, cap, seen)) {
      yield* bridge.deliver({
        environmentId: input.environmentId,
        workspace,
        room: caller.room,
        message: handoffDeliveryMessageId(input.clientRequestId),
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
    return receipt(input, depth, input.clientRequestId);
  });

  return TeamRelay.of({ send });
});

export const layer = Layer.effect(TeamRelay, make);
