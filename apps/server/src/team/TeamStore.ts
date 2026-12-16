import {
  CommandId,
  type ModelSelection,
  type OrchestrationV2Actor,
  type OrchestrationV2CreationSource,
  type ProjectId,
  ThreadId,
} from "@t3tools/contracts";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Schema from "effect/Schema";
import * as SqlClient from "effect/sql/SqlClient";
import * as SqlError from "effect/sql/SqlError";
import type { ThreadManagementSendInput } from "../orchestration-v2/ThreadManagementService.ts";
import {
  buildSendInput,
  decodeDeliveryEvent,
  encodeDeliveryEvent,
  type DeliveryState,
} from "./Delivery.ts";
import { gate, type Choice, type Setup } from "./SetupGate.ts";

// Shared port types, consumed by the delivery/execution/recovery tasks (B8/B9/B11).
export type TeamScope = { readonly workspace: string; readonly room: string };
export type Attempt = TeamScope & {
  readonly message: string;
  readonly member: string;
  readonly attempt: number;
  readonly revision: number;
};
export type Ticket = Attempt & { readonly input: ThreadManagementSendInput };

export type ReserveDeliveryInput = {
  readonly scope: TeamScope;
  readonly message: string;
  readonly text: string;
  readonly member: string;
  readonly attempt: number;
  readonly thread: string;
  readonly command: string;
  readonly projectId: ProjectId;
  readonly modelSelection: ModelSelection;
  readonly createdBy: OrchestrationV2Actor;
  readonly creationSource: OrchestrationV2CreationSource;
};

export type ReserveDeliveryResult = {
  /** False when this workspace/room/message/member/attempt was already reserved. */
  readonly reserved: boolean;
  readonly binding: "bound" | "replaced" | "unchanged";
};

export class TeamStoreVersionConflictError extends Schema.TaggedError<TeamStoreVersionConflictError>()(
  "TeamStoreVersionConflictError",
  { workspace: Schema.String, revision: Schema.Int, actual: Schema.Int },
) {
  override get message(): string {
    return `Team workspace ${this.workspace} moved from revision ${this.revision} to ${this.actual}; refresh before choosing again.`;
  }
}

export class TeamStoreRequestConflictError extends Schema.TaggedError<TeamStoreRequestConflictError>()(
  "TeamStoreRequestConflictError",
  { workspace: Schema.String, id: Schema.String },
) {
  override get message(): string {
    return `Team request ${this.id} was already recorded with a different body.`;
  }
}

export class TeamStoreEventConflictError extends Schema.TaggedError<TeamStoreEventConflictError>()(
  "TeamStoreEventConflictError",
  { workspace: Schema.String, room: Schema.String, id: Schema.String },
) {
  override get message(): string {
    return `Team event ${this.id} in room ${this.room} was already recorded with a different body.`;
  }
}

export class TeamStoreNotFoundError extends Schema.TaggedError<TeamStoreNotFoundError>()(
  "TeamStoreNotFoundError",
  { workspace: Schema.String },
) {
  override get message(): string {
    return `Team workspace ${this.workspace} is not configured.`;
  }
}

export class TeamStoreCorruptDeliveryError extends Schema.TaggedError<TeamStoreCorruptDeliveryError>()(
  "TeamStoreCorruptDeliveryError",
  {
    workspace: Schema.String,
    room: Schema.String,
    messageId: Schema.String,
    member: Schema.String,
    attempt: Schema.Int,
  },
) {
  override get message(): string {
    return `Delivery for message ${this.messageId} to member ${this.member} (attempt ${this.attempt}) in room ${this.room} is missing its thread binding or public event; cannot reconstruct the send.`;
  }
}

export type TeamStoreError =
  | TeamStoreVersionConflictError
  | TeamStoreRequestConflictError
  | TeamStoreEventConflictError
  | TeamStoreNotFoundError
  | TeamStoreCorruptDeliveryError
  | SqlError.SqlError;

export type RequestState = "pending" | "team-ready" | "solo-ready";
export type PostState = "pending" | "replayed";

export interface WorkspaceRecord {
  readonly workspace: string;
  readonly revision: number;
  readonly mode: Setup;
  readonly draft: string | null;
  readonly roster: string | null;
  readonly policy: string;
}

export interface RequestRecord {
  readonly workspace: string;
  readonly room: string;
  readonly id: string;
  readonly body: string;
  readonly state: RequestState;
}

const NEW_POLICY = "{}";

const encodeThreadArchiveBody = (member: string, thread: string, replacedBy: string): string =>
  JSON.stringify({ type: "thread-archived", member, thread, replacedBy });

export class TeamStore extends Context.Service<
  TeamStore,
  {
    /** The setup choice entry: applies confirm/skip atomically; cancel is a no-op. */
    readonly decide: (
      workspace: string,
      revision: number,
      choice: Choice,
    ) => Effect.Effect<Setup, TeamStoreError>;
    /** Records a pending request. Same id and body is a replay; a different body conflicts. */
    readonly post: (
      scope: TeamScope,
      id: string,
      body: string,
    ) => Effect.Effect<PostState, TeamStoreError>;
    readonly saveDraft: (
      workspace: string,
      revision: number,
      draft: string,
    ) => Effect.Effect<void, TeamStoreError>;
    readonly saveRoster: (
      workspace: string,
      revision: number,
      roster: string,
    ) => Effect.Effect<void, TeamStoreError>;
    readonly setup: (
      workspace: string,
    ) => Effect.Effect<WorkspaceRecord | undefined, SqlError.SqlError>;
    readonly pendingRequest: (
      workspace: string,
    ) => Effect.Effect<readonly RequestRecord[], SqlError.SqlError>;
    /** Reserves one send command for a delivery key; returns true only on the first insert. */
    readonly reserveDelivery: (
      workspace: string,
      room: string,
      msg: string,
      member: string,
      attempt: number,
      command: string,
    ) => Effect.Effect<boolean, TeamStoreError>;
    /** Binds a member to a thread; replacing a different thread closes and archives the old one. */
    readonly bindThread: (
      scope: TeamScope,
      member: string,
      thread: string,
    ) => Effect.Effect<"bound" | "replaced" | "unchanged", TeamStoreError>;
    /** Writes one public event; a different body for the same id conflicts. */
    readonly postEvent: (
      scope: TeamScope,
      id: string,
      body: string,
    ) => Effect.Effect<void, TeamStoreError>;
    /** One transaction: reserves the delivery row, binds the thread and writes the public event. */
    readonly reserve: (
      input: ReserveDeliveryInput,
    ) => Effect.Effect<ReserveDeliveryResult, TeamStoreError>;
    /** Reads the recorded state and run id of one reserved delivery. */
    readonly deliveryState: (
      key: Attempt,
    ) => Effect.Effect<
      { readonly state: DeliveryState; readonly run: string | null } | undefined,
      TeamStoreError
    >;
    /** Claims one delivery attempt once; returns null when already claimed, sent, or blocked. */
    readonly claim: (key: Attempt) => Effect.Effect<Ticket | null, TeamStoreError>;
    /**
     * Records the run id and state for a claimed attempt. Transitions are monotonic: `sent` is
     * terminal (never downgraded to `uncertain` or overwritten with a different run); `uncertain`
     * upgrades to `sent` when the run is confirmed; the same `sent` + run is idempotent.
     */
    readonly record: (
      key: Attempt,
      runId: string | null,
      state: DeliveryState,
    ) => Effect.Effect<void, TeamStoreError>;
    /** Replays unacknowledged attempts (pending/claimed) after a restart. */
    readonly recover: (scope: TeamScope) => Effect.Effect<readonly Ticket[], TeamStoreError>;
  }
>()("t3/team/TeamStore") {}

const make = Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;

  const loadWorkspace = (workspace: string) =>
    sql<WorkspaceRecord>`
      SELECT workspace, revision, mode, draft, roster, policy
      FROM yc_workspace WHERE workspace = ${workspace}`.pipe(Effect.map((rows) => rows[0]));

  const post = Effect.fn("TeamStore.post")(function* (scope: TeamScope, id: string, body: string) {
    return yield* sql.withTransaction(
      Effect.gen(function* () {
        yield* sql`
          INSERT INTO yc_workspace (workspace, revision, mode, policy)
          VALUES (${scope.workspace}, 0, 'new', ${NEW_POLICY})
          ON CONFLICT(workspace) DO NOTHING`;
        const existing = yield* sql<{ readonly body: string }>`
          SELECT body FROM yc_request WHERE workspace = ${scope.workspace} AND id = ${id}`;
        if (existing.length > 0) {
          return existing[0]!.body === body
            ? ("replayed" as const)
            : yield* new TeamStoreRequestConflictError({ workspace: scope.workspace, id });
        }
        yield* sql`
          INSERT INTO yc_request (workspace, room, id, body, state)
          VALUES (${scope.workspace}, ${scope.room}, ${id}, ${body}, 'pending')`;
        return "pending" as const;
      }),
    );
  });

  const saveDraft = Effect.fn("TeamStore.saveDraft")(function* (
    workspace: string,
    revision: number,
    draft: string,
  ) {
    return yield* sql.withTransaction(
      Effect.gen(function* () {
        const updated = yield* sql<{ readonly workspace: string }>`
          UPDATE yc_workspace SET draft = ${draft}, revision = revision + 1
          WHERE workspace = ${workspace} AND revision = ${revision}
          RETURNING workspace`;
        if (updated.length > 0) return;
        const current = yield* loadWorkspace(workspace);
        if (current === undefined) return yield* new TeamStoreNotFoundError({ workspace });
        return yield* new TeamStoreVersionConflictError({
          workspace,
          revision,
          actual: current.revision,
        });
      }),
    );
  });

  const saveRoster = Effect.fn("TeamStore.saveRoster")(function* (
    workspace: string,
    revision: number,
    roster: string,
  ) {
    return yield* sql.withTransaction(
      Effect.gen(function* () {
        const updated = yield* sql<{ readonly workspace: string }>`
          UPDATE yc_workspace SET roster = ${roster}, revision = revision + 1
          WHERE workspace = ${workspace} AND revision = ${revision}
          RETURNING workspace`;
        if (updated.length > 0) return;
        const current = yield* loadWorkspace(workspace);
        if (current === undefined) return yield* new TeamStoreNotFoundError({ workspace });
        return yield* new TeamStoreVersionConflictError({
          workspace,
          revision,
          actual: current.revision,
        });
      }),
    );
  });

  const decide = Effect.fn("TeamStore.decide")(function* (
    workspace: string,
    revision: number,
    choice: Choice,
  ) {
    return yield* sql.withTransaction(
      Effect.gen(function* () {
        const current = yield* loadWorkspace(workspace);
        if (current === undefined) return yield* new TeamStoreNotFoundError({ workspace });
        if (current.revision !== revision) {
          return yield* new TeamStoreVersionConflictError({
            workspace,
            revision,
            actual: current.revision,
          });
        }
        // cancel keeps the workspace unconfigured and the pending message untouched: no delivery.
        if (choice === "cancel") return current.mode;
        // A4 persists the choice; roster validity against live instances is the choose-flow
        // layer's job (it drives `gate` with `validRoster` before calling this entry point).
        const next = gate(current.mode, choice, true);
        const updated = yield* sql<{ readonly workspace: string }>`
          UPDATE yc_workspace SET mode = ${next}, revision = revision + 1
          WHERE workspace = ${workspace} AND revision = ${revision}
          RETURNING workspace`;
        if (updated.length === 0) {
          return yield* new TeamStoreVersionConflictError({
            workspace,
            revision,
            actual: current.revision,
          });
        }
        // Consume only the still-pending request, so re-forming a team never replays consumed ones.
        const ready: RequestState = choice === "confirm" ? "team-ready" : "solo-ready";
        yield* sql`
          UPDATE yc_request SET state = ${ready}
          WHERE workspace = ${workspace} AND state = 'pending'`;
        return next;
      }),
    );
  });

  const setup = Effect.fn("TeamStore.setup")(function* (workspace: string) {
    return yield* loadWorkspace(workspace);
  });

  const pendingRequest = Effect.fn("TeamStore.pendingRequest")(function* (workspace: string) {
    return yield* sql<RequestRecord>`
      SELECT workspace, room, id, body, state FROM yc_request
      WHERE workspace = ${workspace} AND state = 'pending' ORDER BY id`;
  });

  const reserveDelivery = Effect.fn("TeamStore.reserveDelivery")(function* (
    workspace: string,
    room: string,
    msg: string,
    member: string,
    attempt: number,
    command: string,
  ) {
    const rows = yield* sql<{ readonly command: string }>`
      INSERT INTO yc_delivery(workspace,room,msg,member,attempt,command,state)
      VALUES (${workspace},${room},${msg},${member},${attempt},${command},'pending')
      ON CONFLICT(workspace,room,msg,member,attempt) DO NOTHING RETURNING command`;
    return rows.length === 1;
  });

  const bindThread = Effect.fn("TeamStore.bindThread")(function* (
    scope: TeamScope,
    member: string,
    thread: string,
  ) {
    return yield* sql.withTransaction(
      Effect.gen(function* () {
        const existing = yield* sql<{ readonly thread: string }>`
          SELECT thread FROM yc_binding
          WHERE workspace = ${scope.workspace} AND room = ${scope.room} AND member = ${member}`;
        if (existing.length === 0) {
          yield* sql`
            INSERT INTO yc_binding (workspace, room, member, thread)
            VALUES (${scope.workspace}, ${scope.room}, ${member}, ${thread})`;
          return "bound" as const;
        }
        const current = existing[0]!.thread;
        if (current === thread) return "unchanged" as const;
        // Member replacement: close the old binding and archive its history before rebinding.
        yield* sql`
          INSERT INTO yc_event (workspace, room, id, body)
          VALUES (${scope.workspace}, ${scope.room}, ${`thread-archive:${member}:${current}`},
            ${encodeThreadArchiveBody(member, current, thread)})
          ON CONFLICT(workspace, room, id) DO NOTHING`;
        yield* sql`
          UPDATE yc_binding SET thread = ${thread}
          WHERE workspace = ${scope.workspace} AND room = ${scope.room} AND member = ${member}`;
        return "replaced" as const;
      }),
    );
  });

  const postEvent = Effect.fn("TeamStore.postEvent")(function* (
    scope: TeamScope,
    id: string,
    body: string,
  ) {
    return yield* sql.withTransaction(
      Effect.gen(function* () {
        const existing = yield* sql<{ readonly body: string }>`
          SELECT body FROM yc_event WHERE workspace = ${scope.workspace} AND room = ${scope.room} AND id = ${id}`;
        if (existing.length > 0) {
          if (existing[0]!.body === body) return;
          return yield* new TeamStoreEventConflictError({
            workspace: scope.workspace,
            room: scope.room,
            id,
          });
        }
        yield* sql`
          INSERT INTO yc_event (workspace, room, id, body)
          VALUES (${scope.workspace}, ${scope.room}, ${id}, ${body})
          ON CONFLICT(workspace, room, id) DO NOTHING`;
      }),
    );
  });

  const reserve = Effect.fn("TeamStore.reserve")(function* (input: ReserveDeliveryInput) {
    return yield* sql.withTransaction(
      Effect.gen(function* () {
        const reserved = yield* reserveDelivery(
          input.scope.workspace,
          input.scope.room,
          input.message,
          input.member,
          input.attempt,
          input.command,
        );
        const binding = yield* bindThread(input.scope, input.member, input.thread);
        yield* postEvent(
          input.scope,
          input.message,
          encodeDeliveryEvent({
            type: "delivery",
            message: input.message,
            text: input.text,
            projectId: input.projectId,
            modelSelection: input.modelSelection,
            createdBy: input.createdBy,
            creationSource: input.creationSource,
          }),
        );
        return { reserved, binding };
      }),
    );
  });

  const readTicket = Effect.fn("TeamStore.readTicket")(function* (key: Attempt, command: string) {
    const binding = yield* sql<{ readonly thread: string }>`
      SELECT thread FROM yc_binding
      WHERE workspace = ${key.workspace} AND room = ${key.room} AND member = ${key.member}`;
    const event = yield* sql<{ readonly body: string }>`
      SELECT body FROM yc_event
      WHERE workspace = ${key.workspace} AND room = ${key.room} AND id = ${key.message}`;
    const thread = binding[0]?.thread;
    const decoded = event[0] === undefined ? null : decodeDeliveryEvent(event[0].body);
    if (thread === undefined || decoded === null) {
      return yield* new TeamStoreCorruptDeliveryError({
        workspace: key.workspace,
        room: key.room,
        messageId: key.message,
        member: key.member,
        attempt: key.attempt,
      });
    }
    const input = buildSendInput({
      workspace: key.workspace,
      room: key.room,
      message: key.message,
      member: key.member,
      attempt: key.attempt,
      threadId: ThreadId.make(thread),
      commandId: CommandId.make(command),
      context: decoded,
    });
    return { ...key, input };
  });

  const deliveryState = Effect.fn("TeamStore.deliveryState")(function* (key: Attempt) {
    const rows = yield* sql<{ readonly state: string; readonly run: string | null }>`
      SELECT state, run FROM yc_delivery
      WHERE workspace = ${key.workspace} AND room = ${key.room} AND msg = ${key.message}
        AND member = ${key.member} AND attempt = ${key.attempt}`;
    const row = rows[0];
    if (row === undefined) return undefined;
    return { state: row.state as DeliveryState, run: row.run };
  });

  const claim = Effect.fn("TeamStore.claim")(function* (key: Attempt) {
    return yield* sql.withTransaction(
      Effect.gen(function* () {
        const row = yield* sql<{ readonly command: string; readonly state: string }>`
          SELECT command, state FROM yc_delivery
          WHERE workspace = ${key.workspace} AND room = ${key.room} AND msg = ${key.message}
            AND member = ${key.member} AND attempt = ${key.attempt}`;
        if (row.length === 0) return null;
        const command = row[0]!.command;
        const state = row[0]!.state;
        if (state === "sent" || state === "uncertain") return null;
        if (state === "pending") {
          const updated = yield* sql<{ readonly command: string }>`
            UPDATE yc_delivery SET state = 'claimed'
            WHERE workspace = ${key.workspace} AND room = ${key.room} AND msg = ${key.message}
              AND member = ${key.member} AND attempt = ${key.attempt} AND state = 'pending'
            RETURNING command`;
          if (updated.length === 0) return null;
        }
        return yield* readTicket(key, command);
      }),
    );
  });

  const record = Effect.fn("TeamStore.record")(function* (
    key: Attempt,
    runId: string | null,
    state: DeliveryState,
  ) {
    yield* sql.withTransaction(
      Effect.gen(function* () {
        if (state === "sent") {
          // `sent` is terminal: upgrade only when not already sent, or when the same run is
          // replayed. A conflicting different run keeps the original (documented choice).
          yield* sql`
            UPDATE yc_delivery SET state = 'sent', run = ${runId}
            WHERE workspace = ${key.workspace} AND room = ${key.room} AND msg = ${key.message}
              AND member = ${key.member} AND attempt = ${key.attempt}
              AND (state != 'sent' OR run = ${runId} OR run IS NULL)`;
          return;
        }
        // A non-sent transition never downgrades a recorded `sent`.
        yield* sql`
          UPDATE yc_delivery SET state = ${state}, run = ${runId}
          WHERE workspace = ${key.workspace} AND room = ${key.room} AND msg = ${key.message}
            AND member = ${key.member} AND attempt = ${key.attempt}
            AND state != 'sent'`;
      }),
    );
  });

  const recover = Effect.fn("TeamStore.recover")(function* (scope: TeamScope) {
    const rows = yield* sql<{
      readonly msg: string;
      readonly member: string;
      readonly attempt: number;
      readonly command: string;
    }>`
      SELECT msg, member, attempt, command FROM yc_delivery
      WHERE workspace = ${scope.workspace} AND room = ${scope.room}
        AND state IN ('pending', 'claimed')
      ORDER BY msg, member, attempt`;
    return yield* Effect.forEach(
      rows,
      (row) =>
        readTicket(
          {
            workspace: scope.workspace,
            room: scope.room,
            message: row.msg,
            member: row.member,
            attempt: row.attempt,
            revision: 0,
          },
          row.command,
        ),
      { discard: false },
    );
  });

  return TeamStore.of({
    decide,
    post,
    saveDraft,
    saveRoster,
    setup,
    pendingRequest,
    reserveDelivery,
    bindThread,
    postEvent,
    reserve,
    deliveryState,
    claim,
    record,
    recover,
  });
});

export const layer = Layer.effect(TeamStore, make);
