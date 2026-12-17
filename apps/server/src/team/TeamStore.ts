import {
  CommandId,
  type ModelSelection,
  type OrchestrationV2Actor,
  type OrchestrationV2CreationSource,
  type ProjectId,
  ThreadId,
  type ThreadToolOverrides,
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
  deliveryEventsEquivalent,
  encodeDeliveryEvent,
  type DeliveryEventBody,
  type DeliveryState,
} from "./Delivery.ts";
import { sortClaims, type Claim } from "./FileClaims.ts";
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

/** B9 task rows share `yc_task` with B7 leases under a distinct id prefix, so neither clobbers the other. */
const TASK_PREFIX = "task:";

export type TaskState =
  | "queued"
  | "claimed"
  | "running"
  | "stopping"
  | "review"
  | "accepted"
  | "failed"
  | "blocked";

/** A task as authored by a planner or manual breakdown, before any execution state exists. */
export type NewTask = {
  readonly id: string;
  readonly title: string;
  readonly member: string;
  readonly deps: readonly string[];
  readonly reviewer: string | null;
  readonly files: readonly Claim[];
};

/** A task with its persisted execution state. `revision` guards optimistic transitions. */
export type TaskRecord = NewTask & {
  readonly state: TaskState;
  readonly attempt: number;
  readonly revision: number;
  readonly artifact: string | null;
  readonly error: string | null;
};

export type ReviewResult = {
  readonly task: TaskRecord;
  readonly summary: boolean;
  /** True only when this call actually accepted or requeued the task (not a stale/no-op review). */
  readonly changed: boolean;
};

/** Claims a queued task and reserves its member delivery in one transaction. */
export type ClaimTaskReserveInput = ReserveDeliveryInput & {
  readonly taskId: string;
  readonly taskRevision: number;
};

export type ClaimTaskReserveResult = {
  readonly task: TaskRecord | null;
  readonly reserved: boolean;
  readonly binding: "bound" | "replaced" | "unchanged";
};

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
  /** Thread creation metadata needed to rebuild an isolated thread on recovery. */
  readonly branch?: string | null;
  readonly worktreePath?: string | null;
  readonly toolOverrides?: ThreadToolOverrides;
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

export class TeamStoreTaskNotFoundError extends Schema.TaggedError<TeamStoreTaskNotFoundError>()(
  "TeamStoreTaskNotFoundError",
  { workspace: Schema.String, room: Schema.String, id: Schema.String },
) {
  override get message(): string {
    return `Team task ${this.id} in room ${this.room} does not exist.`;
  }
}

export class TeamStoreTaskRevisionConflictError extends Schema.TaggedError<TeamStoreTaskRevisionConflictError>()(
  "TeamStoreTaskRevisionConflictError",
  {
    workspace: Schema.String,
    room: Schema.String,
    id: Schema.String,
    revision: Schema.Int,
    actual: Schema.Int,
  },
) {
  override get message(): string {
    return `Team task ${this.id} moved from revision ${this.revision} to ${this.actual}; re-read before transitioning.`;
  }
}

export class TeamStoreTaskStateError extends Schema.TaggedError<TeamStoreTaskStateError>()(
  "TeamStoreTaskStateError",
  {
    workspace: Schema.String,
    room: Schema.String,
    id: Schema.String,
    state: Schema.String,
    expected: Schema.String,
  },
) {
  override get message(): string {
    return `Team task ${this.id} is ${this.state}; expected ${this.expected}.`;
  }
}

export class TeamStoreTaskConflictError extends Schema.TaggedError<TeamStoreTaskConflictError>()(
  "TeamStoreTaskConflictError",
  { workspace: Schema.String, room: Schema.String, id: Schema.String },
) {
  override get message(): string {
    return `Team task ${this.id} in room ${this.room} already exists with a different body.`;
  }
}

export class TeamStoreTaskCorruptError extends Schema.TaggedError<TeamStoreTaskCorruptError>()(
  "TeamStoreTaskCorruptError",
  { workspace: Schema.String, room: Schema.String, id: Schema.String },
) {
  override get message(): string {
    return `Team task ${this.id} in room ${this.room} has an invalid stored body.`;
  }
}

export type TeamStoreError =
  | TeamStoreVersionConflictError
  | TeamStoreRequestConflictError
  | TeamStoreEventConflictError
  | TeamStoreNotFoundError
  | TeamStoreCorruptDeliveryError
  | TeamStoreTaskNotFoundError
  | TeamStoreTaskRevisionConflictError
  | TeamStoreTaskStateError
  | TeamStoreTaskConflictError
  | TeamStoreTaskCorruptError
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

/** B11 room pause marker lives as a stable yc_event id; it closes new claims without a migration. */
const PAUSE_EVENT_ID = "pause";
const PAUSE_BODY = JSON.stringify({ type: "pause" });

const encodeAssignBody = (taskId: string, from: string, to: string, attempt: number): string =>
  JSON.stringify({ type: "assign", taskId, from, to, attempt });

const encodeThreadArchiveBody = (member: string, thread: string, replacedBy: string): string =>
  JSON.stringify({ type: "thread-archived", member, thread, replacedBy });

const encodeSummary = (accepted: readonly string[]): string =>
  JSON.stringify({ type: "summary", accepted: [...accepted].sort() });

const TASK_STATES: readonly string[] = [
  "queued",
  "claimed",
  "running",
  "stopping",
  "review",
  "accepted",
  "failed",
  "blocked",
];

const isTaskState = (value: unknown): value is TaskState =>
  typeof value === "string" && TASK_STATES.includes(value);

/** Tasks in these states hold a capacity slot: claimed reserves one, running uses one, stopping still holds it. */
const ACTIVE_TASK_STATES: ReadonlySet<TaskState> = new Set(["claimed", "running", "stopping"]);

const isClaim = (value: unknown): value is Claim =>
  typeof value === "object" &&
  value !== null &&
  "path" in value &&
  typeof (value as { path: unknown }).path === "string" &&
  "write" in value &&
  typeof (value as { write: unknown }).write === "boolean";

type TaskBody = {
  readonly title: string;
  readonly member: string;
  readonly deps: readonly string[];
  readonly reviewer: string | null;
  readonly files: readonly Claim[];
  readonly state: TaskState;
  readonly attempt: number;
  readonly artifact: string | null;
  readonly error: string | null;
};

const taskBodyOf = (task: TaskRecord): TaskBody => ({
  title: task.title,
  member: task.member,
  deps: task.deps,
  reviewer: task.reviewer,
  files: task.files,
  state: task.state,
  attempt: task.attempt,
  artifact: task.artifact,
  error: task.error,
});

const encodeTaskBody = (body: TaskBody): string =>
  JSON.stringify({ ...body, files: sortClaims(body.files) });

const decodeTaskBody = (raw: string): TaskBody | null => {
  let value: unknown;
  try {
    value = JSON.parse(raw);
  } catch {
    return null;
  }
  if (typeof value !== "object" || value === null) return null;
  const o = value as Record<string, unknown>;
  if (typeof o.title !== "string" || typeof o.member !== "string") return null;
  if (!Array.isArray(o.deps) || !o.deps.every((d) => typeof d === "string")) return null;
  if (o.reviewer !== null && typeof o.reviewer !== "string") return null;
  if (!Array.isArray(o.files) || !o.files.every(isClaim)) return null;
  if (!isTaskState(o.state)) return null;
  if (typeof o.attempt !== "number" || !Number.isInteger(o.attempt)) return null;
  if (o.artifact !== null && typeof o.artifact !== "string") return null;
  if (o.error !== null && typeof o.error !== "string") return null;
  return {
    title: o.title,
    member: o.member,
    deps: o.deps,
    reviewer: o.reviewer,
    files: o.files,
    state: o.state,
    attempt: o.attempt,
    artifact: o.artifact,
    error: o.error,
  };
};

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
    /** One request row's state and room, for the deliveryFrom anchor validation. */
    readonly readRequestState: (
      workspace: string,
      id: string,
    ) => Effect.Effect<
      { readonly state: string; readonly room: string } | undefined,
      SqlError.SqlError
    >;
    /**
     * Marks a parked request delivered after its team delivery succeeded; only a row still
     * in state team-ready moves (a stale or concurrent duplicate never downgrades delivered).
     */
    readonly markDelivered: (
      workspace: string,
      room: string,
      id: string,
    ) => Effect.Effect<void, SqlError.SqlError>;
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
    /** Persists a validated task graph (queued, attempt 1). Replays an identical graph. */
    readonly createTasks: (
      scope: TeamScope,
      tasks: readonly NewTask[],
    ) => Effect.Effect<readonly TaskRecord[], TeamStoreError>;
    /** Reads every B9 task in the room, deterministic id order, never B7 `lease:` rows. */
    readonly readTasks: (scope: TeamScope) => Effect.Effect<readonly TaskRecord[], TeamStoreError>;
    /** Counts capacity-consuming tasks (claimed|running) across the whole workspace, every room. */
    readonly activeTaskCount: (workspace: string) => Effect.Effect<number, TeamStoreError>;
    /** Conditional queued -> claimed; null when the task was already claimed or moved on. */
    readonly claimTask: (
      scope: TeamScope,
      id: string,
      revision: number,
    ) => Effect.Effect<TaskRecord | null, TeamStoreError>;
    /** claimed -> running, only once the member actually started; idempotent for running. */
    readonly startTask: (
      scope: TeamScope,
      id: string,
      revision: number,
    ) => Effect.Effect<TaskRecord, TeamStoreError>;
    /** running -> review; late events from an older attempt are ignored. */
    readonly finishTask: (
      scope: TeamScope,
      id: string,
      attempt: number,
      revision: number,
      artifact: string,
    ) => Effect.Effect<TaskRecord, TeamStoreError>;
    /** claimed|running -> failed; failure blocks only successors. */
    readonly failTask: (
      scope: TeamScope,
      id: string,
      attempt: number,
      revision: number,
      error: string,
    ) => Effect.Effect<TaskRecord, TeamStoreError>;
    /** queued|blocked -> failed, for cancelling work that never started. */
    readonly cancelTask: (
      scope: TeamScope,
      id: string,
      attempt: number,
      revision: number,
      error: string,
    ) => Effect.Effect<TaskRecord, TeamStoreError>;
    /** review -> accepted (no attempt bump) or review -> queued (attempt + 1). */
    readonly reviewTask: (
      scope: TeamScope,
      id: string,
      attempt: number,
      revision: number,
      accepted: boolean,
      opinion: string,
    ) => Effect.Effect<ReviewResult, TeamStoreError>;
    /** queued -> claimed plus delivery row + binding + event, all in one transaction. */
    readonly claimTaskAndReserve: (
      input: ClaimTaskReserveInput,
    ) => Effect.Effect<ClaimTaskReserveResult, TeamStoreError>;
    /** claimed|running -> stopping; idempotent once already stopping. */
    readonly stopTask: (
      scope: TeamScope,
      id: string,
      revision: number,
    ) => Effect.Effect<TaskRecord, TeamStoreError>;
    /** Reads one task, throwing the shared not-found/corrupt errors otherwise. */
    readonly readTask: (scope: TeamScope, id: string) => Effect.Effect<TaskRecord, TeamStoreError>;
    /** Reassigns a queued|failed|blocked task to a new member with a fresh attempt. */
    readonly reassignTask: (
      scope: TeamScope,
      id: string,
      revision: number,
      member: string,
    ) => Effect.Effect<TaskRecord, TeamStoreError>;
    /** Writes or clears the room pause marker that closes new claims. */
    readonly setPaused: (scope: TeamScope, paused: boolean) => Effect.Effect<void, TeamStoreError>;
    /** True when the room is paused and new claims must stay queued. */
    readonly isPaused: (scope: TeamScope) => Effect.Effect<boolean, TeamStoreError>;
    /** Every delivery row in the room with its reconstructed send input, for restart reconciliation. */
    readonly readDeliveries: (scope: TeamScope) => Effect.Effect<
      readonly {
        readonly key: Attempt;
        readonly command: string;
        readonly state: DeliveryState;
        readonly run: string | null;
        readonly input: ThreadManagementSendInput;
        readonly branch: string | null | undefined;
        readonly worktreePath: string | null | undefined;
        readonly toolOverrides: ThreadToolOverrides | undefined;
      }[],
      TeamStoreError
    >;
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

  const readRequestState = Effect.fn("TeamStore.readRequestState")(function* (
    workspace: string,
    id: string,
  ) {
    const rows = yield* sql<{ readonly state: string; readonly room: string }>`
      SELECT state, room FROM yc_request WHERE workspace = ${workspace} AND id = ${id}`;
    return rows[0];
  });

  const markDelivered = Effect.fn("TeamStore.markDelivered")(function* (
    workspace: string,
    room: string,
    id: string,
  ) {
    yield* sql`
      UPDATE yc_request SET state = 'delivered'
      WHERE workspace = ${workspace} AND room = ${room} AND id = ${id} AND state = 'team-ready'`;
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

  /**
   * Delivery-event idempotent post: replays a same-id delivery only when its body is semantically
   * equal, treating legacy rows (missing branch/worktree/tool metadata) as equivalent to a fresh
   * reservation that writes `branch: null`/`worktreePath: null`. A genuine difference still conflicts.
   */
  const postDeliveryEvent = Effect.fn("TeamStore.postDeliveryEvent")(function* (
    scope: TeamScope,
    id: string,
    body: DeliveryEventBody,
  ) {
    const encoded = encodeDeliveryEvent(body);
    return yield* sql.withTransaction(
      Effect.gen(function* () {
        const existing = yield* sql<{ readonly body: string }>`
          SELECT body FROM yc_event
          WHERE workspace = ${scope.workspace} AND room = ${scope.room} AND id = ${id}`;
        if (existing.length > 0) {
          if (existing[0]!.body === encoded) return;
          const decoded = decodeDeliveryEvent(existing[0]!.body);
          // Leave the legacy stored body untouched on a semantic match (append-only event log).
          if (decoded !== null && deliveryEventsEquivalent(decoded, body)) return;
          return yield* new TeamStoreEventConflictError({
            workspace: scope.workspace,
            room: scope.room,
            id,
          });
        }
        yield* sql`
          INSERT INTO yc_event (workspace, room, id, body)
          VALUES (${scope.workspace}, ${scope.room}, ${id}, ${encoded})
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
        yield* postDeliveryEvent(input.scope, input.message, {
          type: "delivery",
          message: input.message,
          text: input.text,
          projectId: input.projectId,
          modelSelection: input.modelSelection,
          createdBy: input.createdBy,
          creationSource: input.creationSource,
          branch: input.branch ?? null,
          worktreePath: input.worktreePath ?? null,
          ...(input.toolOverrides === undefined ? {} : { toolOverrides: input.toolOverrides }),
        });
        return { reserved, binding };
      }),
    );
  });

  const readDeliveryRecord = Effect.fn("TeamStore.readDeliveryRecord")(function* (
    key: Attempt,
    command: string,
  ) {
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
    return {
      input,
      branch: decoded.branch,
      worktreePath: decoded.worktreePath,
      toolOverrides: decoded.toolOverrides,
    };
  });

  const readTicket = Effect.fn("TeamStore.readTicket")(function* (key: Attempt, command: string) {
    const { input } = yield* readDeliveryRecord(key, command);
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

  const loadTask = Effect.fn("TeamStore.loadTask")(function* (scope: TeamScope, id: string) {
    const rows = yield* sql<{ readonly revision: number; readonly body: string }>`
      SELECT revision, body FROM yc_task
      WHERE workspace = ${scope.workspace} AND room = ${scope.room} AND id = ${TASK_PREFIX + id}`;
    if (rows.length === 0) {
      return yield* new TeamStoreTaskNotFoundError({
        workspace: scope.workspace,
        room: scope.room,
        id,
      });
    }
    const body = decodeTaskBody(rows[0]!.body);
    if (body === null) {
      return yield* new TeamStoreTaskCorruptError({
        workspace: scope.workspace,
        room: scope.room,
        id,
      });
    }
    return { ...body, id, revision: rows[0]!.revision } satisfies TaskRecord;
  });

  const updateTaskRow = (scope: TeamScope, id: string, revision: number, body: TaskBody) =>
    sql<{ readonly revision: number }>`
      UPDATE yc_task SET revision = revision + 1, body = ${encodeTaskBody(body)}
      WHERE workspace = ${scope.workspace} AND room = ${scope.room} AND id = ${TASK_PREFIX + id}
        AND revision = ${revision}
      RETURNING revision`;

  const readTasks = Effect.fn("TeamStore.readTasks")(function* (scope: TeamScope) {
    const rows = yield* sql<{
      readonly id: string;
      readonly revision: number;
      readonly body: string;
    }>`
      SELECT id, revision, body FROM yc_task
      WHERE workspace = ${scope.workspace} AND room = ${scope.room} AND id LIKE ${TASK_PREFIX + "%"}
      ORDER BY id`;
    return yield* Effect.forEach(rows, (row) =>
      Effect.gen(function* () {
        const body = decodeTaskBody(row.body);
        if (body === null) {
          return yield* new TeamStoreTaskCorruptError({
            workspace: scope.workspace,
            room: scope.room,
            id: row.id.slice(TASK_PREFIX.length),
          });
        }
        return {
          ...body,
          id: row.id.slice(TASK_PREFIX.length),
          revision: row.revision,
        } satisfies TaskRecord;
      }),
    );
  });

  const activeTaskCount = Effect.fn("TeamStore.activeTaskCount")(function* (workspace: string) {
    const rows = yield* sql<{ readonly body: string }>`
      SELECT body FROM yc_task
      WHERE workspace = ${workspace} AND id LIKE ${TASK_PREFIX + "%"}`;
    return rows.filter((row) => {
      const body = decodeTaskBody(row.body);
      return body !== null && ACTIVE_TASK_STATES.has(body.state);
    }).length;
  });

  const createTasks = Effect.fn("TeamStore.createTasks")(function* (
    scope: TeamScope,
    tasks: readonly NewTask[],
  ) {
    return yield* sql.withTransaction(
      Effect.gen(function* () {
        for (const task of tasks) {
          const body = encodeTaskBody({
            title: task.title,
            member: task.member,
            deps: task.deps,
            reviewer: task.reviewer,
            files: task.files,
            state: "queued",
            attempt: 1,
            artifact: null,
            error: null,
          });
          const existing = yield* sql<{ readonly body: string }>`
            SELECT body FROM yc_task
            WHERE workspace = ${scope.workspace} AND room = ${scope.room} AND id = ${TASK_PREFIX + task.id}`;
          if (existing.length > 0) {
            if (existing[0]!.body === body) continue;
            return yield* new TeamStoreTaskConflictError({
              workspace: scope.workspace,
              room: scope.room,
              id: task.id,
            });
          }
          yield* sql`
            INSERT INTO yc_task (workspace, room, id, revision, body)
            VALUES (${scope.workspace}, ${scope.room}, ${TASK_PREFIX + task.id}, 0, ${body})`;
        }
        return yield* readTasks(scope);
      }),
    );
  });

  const claimTask = Effect.fn("TeamStore.claimTask")(function* (
    scope: TeamScope,
    id: string,
    revision: number,
  ) {
    // B11 pause: a paused room never moves queued -> claimed.
    if (yield* isPaused(scope)) return null;
    return yield* sql.withTransaction(
      Effect.gen(function* () {
        const task = yield* loadTask(scope, id);
        if (task.revision !== revision) {
          return yield* new TeamStoreTaskRevisionConflictError({
            workspace: scope.workspace,
            room: scope.room,
            id,
            revision,
            actual: task.revision,
          });
        }
        if (task.state !== "queued") return null;
        const updated = yield* updateTaskRow(
          scope,
          id,
          revision,
          taskBodyOf({ ...task, state: "claimed" }),
        );
        if (updated.length === 0) {
          return yield* new TeamStoreTaskRevisionConflictError({
            workspace: scope.workspace,
            room: scope.room,
            id,
            revision,
            actual: task.revision,
          });
        }
        return { ...task, state: "claimed" as const, revision: updated[0]!.revision };
      }),
    );
  });

  const startTask = Effect.fn("TeamStore.startTask")(function* (
    scope: TeamScope,
    id: string,
    revision: number,
  ) {
    return yield* sql.withTransaction(
      Effect.gen(function* () {
        const task = yield* loadTask(scope, id);
        if (task.revision !== revision) {
          return yield* new TeamStoreTaskRevisionConflictError({
            workspace: scope.workspace,
            room: scope.room,
            id,
            revision,
            actual: task.revision,
          });
        }
        if (task.state === "running") return task;
        if (task.state !== "claimed") {
          return yield* new TeamStoreTaskStateError({
            workspace: scope.workspace,
            room: scope.room,
            id,
            state: task.state,
            expected: "claimed",
          });
        }
        const updated = yield* updateTaskRow(
          scope,
          id,
          revision,
          taskBodyOf({ ...task, state: "running" }),
        );
        if (updated.length === 0) {
          return yield* new TeamStoreTaskRevisionConflictError({
            workspace: scope.workspace,
            room: scope.room,
            id,
            revision,
            actual: task.revision,
          });
        }
        return { ...task, state: "running" as const, revision: updated[0]!.revision };
      }),
    );
  });

  const finishTask = Effect.fn("TeamStore.finishTask")(function* (
    scope: TeamScope,
    id: string,
    attempt: number,
    revision: number,
    artifact: string,
  ) {
    return yield* sql.withTransaction(
      Effect.gen(function* () {
        const task = yield* loadTask(scope, id);
        if (task.attempt !== attempt) return task;
        if (task.revision !== revision) {
          return yield* new TeamStoreTaskRevisionConflictError({
            workspace: scope.workspace,
            room: scope.room,
            id,
            revision,
            actual: task.revision,
          });
        }
        if (task.state === "review") return task;
        if (task.state !== "running") {
          return yield* new TeamStoreTaskStateError({
            workspace: scope.workspace,
            room: scope.room,
            id,
            state: task.state,
            expected: "running",
          });
        }
        const updated = yield* updateTaskRow(
          scope,
          id,
          revision,
          taskBodyOf({ ...task, state: "review", artifact }),
        );
        if (updated.length === 0) {
          return yield* new TeamStoreTaskRevisionConflictError({
            workspace: scope.workspace,
            room: scope.room,
            id,
            revision,
            actual: task.revision,
          });
        }
        return { ...task, state: "review" as const, artifact, revision: updated[0]!.revision };
      }),
    );
  });

  const failTask = Effect.fn("TeamStore.failTask")(function* (
    scope: TeamScope,
    id: string,
    attempt: number,
    revision: number,
    error: string,
  ) {
    return yield* sql.withTransaction(
      Effect.gen(function* () {
        const task = yield* loadTask(scope, id);
        if (task.attempt !== attempt) return task;
        if (task.revision !== revision) {
          return yield* new TeamStoreTaskRevisionConflictError({
            workspace: scope.workspace,
            room: scope.room,
            id,
            revision,
            actual: task.revision,
          });
        }
        if (task.state === "failed") return task;
        if (task.state !== "claimed" && task.state !== "running" && task.state !== "stopping") {
          return yield* new TeamStoreTaskStateError({
            workspace: scope.workspace,
            room: scope.room,
            id,
            state: task.state,
            expected: "claimed|running|stopping",
          });
        }
        const updated = yield* updateTaskRow(
          scope,
          id,
          revision,
          taskBodyOf({ ...task, state: "failed", error }),
        );
        if (updated.length === 0) {
          return yield* new TeamStoreTaskRevisionConflictError({
            workspace: scope.workspace,
            room: scope.room,
            id,
            revision,
            actual: task.revision,
          });
        }
        return { ...task, state: "failed" as const, error, revision: updated[0]!.revision };
      }),
    );
  });

  const reviewTask = Effect.fn("TeamStore.reviewTask")(function* (
    scope: TeamScope,
    id: string,
    attempt: number,
    revision: number,
    accepted: boolean,
    opinion: string,
  ) {
    return yield* sql.withTransaction(
      Effect.gen(function* () {
        const task = yield* loadTask(scope, id);
        // A late event from an older attempt never rewrites the newer attempt.
        if (task.attempt !== attempt) return { task, summary: false, changed: false };
        if (task.revision !== revision) {
          return yield* new TeamStoreTaskRevisionConflictError({
            workspace: scope.workspace,
            room: scope.room,
            id,
            revision,
            actual: task.revision,
          });
        }
        // Duplicate review (already accepted, or already rejected back to queued) is a no-op.
        if (task.state === "accepted" || task.state === "queued") {
          return { task, summary: false, changed: false };
        }
        if (task.state !== "review") {
          return yield* new TeamStoreTaskStateError({
            workspace: scope.workspace,
            room: scope.room,
            id,
            state: task.state,
            expected: "review",
          });
        }
        const next: TaskRecord = accepted
          ? { ...task, state: "accepted" }
          : { ...task, state: "queued", attempt: task.attempt + 1, error: opinion };
        const updated = yield* updateTaskRow(scope, id, revision, taskBodyOf(next));
        if (updated.length === 0) {
          return yield* new TeamStoreTaskRevisionConflictError({
            workspace: scope.workspace,
            room: scope.room,
            id,
            revision,
            actual: task.revision,
          });
        }
        const result = { ...next, revision: updated[0]!.revision };
        if (!accepted) return { task: result, summary: false, changed: true };
        // Acceptance releases dependents and, once every task is accepted, emits one summary.
        // The id is namespaced by the last-accepted task so a new wave never collides with a
        // previous wave's `summary` event (accepted is terminal, so `id` is unique per wave).
        const all = yield* readTasks(scope);
        const summary = all.every((t) => t.state === "accepted");
        if (summary) {
          yield* postEvent(scope, `summary:${id}`, encodeSummary(all.map((t) => t.id)));
        }
        return { task: result, summary, changed: true };
      }),
    );
  });

  const cancelTask = Effect.fn("TeamStore.cancelTask")(function* (
    scope: TeamScope,
    id: string,
    attempt: number,
    revision: number,
    error: string,
  ) {
    return yield* sql.withTransaction(
      Effect.gen(function* () {
        const task = yield* loadTask(scope, id);
        if (task.attempt !== attempt) return task;
        if (task.revision !== revision) {
          return yield* new TeamStoreTaskRevisionConflictError({
            workspace: scope.workspace,
            room: scope.room,
            id,
            revision,
            actual: task.revision,
          });
        }
        if (task.state === "failed") return task;
        if (task.state !== "queued" && task.state !== "blocked") {
          return yield* new TeamStoreTaskStateError({
            workspace: scope.workspace,
            room: scope.room,
            id,
            state: task.state,
            expected: "queued|blocked",
          });
        }
        const updated = yield* updateTaskRow(
          scope,
          id,
          revision,
          taskBodyOf({ ...task, state: "failed", error }),
        );
        if (updated.length === 0) {
          return yield* new TeamStoreTaskRevisionConflictError({
            workspace: scope.workspace,
            room: scope.room,
            id,
            revision,
            actual: task.revision,
          });
        }
        return { ...task, state: "failed" as const, error, revision: updated[0]!.revision };
      }),
    );
  });

  const claimTaskAndReserve = Effect.fn("TeamStore.claimTaskAndReserve")(function* (
    input: ClaimTaskReserveInput,
  ) {
    return yield* sql.withTransaction(
      Effect.gen(function* () {
        const claimed = yield* claimTask(input.scope, input.taskId, input.taskRevision);
        if (claimed === null) {
          return { task: null, reserved: false, binding: "unchanged" as const };
        }
        const reserved = yield* reserveDelivery(
          input.scope.workspace,
          input.scope.room,
          input.message,
          input.member,
          input.attempt,
          input.command,
        );
        const binding = yield* bindThread(input.scope, input.member, input.thread);
        yield* postDeliveryEvent(input.scope, input.message, {
          type: "delivery",
          message: input.message,
          text: input.text,
          projectId: input.projectId,
          modelSelection: input.modelSelection,
          createdBy: input.createdBy,
          creationSource: input.creationSource,
          branch: input.branch ?? null,
          worktreePath: input.worktreePath ?? null,
          ...(input.toolOverrides === undefined ? {} : { toolOverrides: input.toolOverrides }),
        });
        return { task: claimed, reserved, binding };
      }),
    );
  });

  const stopTask = Effect.fn("TeamStore.stopTask")(function* (
    scope: TeamScope,
    id: string,
    revision: number,
  ) {
    return yield* sql.withTransaction(
      Effect.gen(function* () {
        const task = yield* loadTask(scope, id);
        if (task.revision !== revision) {
          return yield* new TeamStoreTaskRevisionConflictError({
            workspace: scope.workspace,
            room: scope.room,
            id,
            revision,
            actual: task.revision,
          });
        }
        if (task.state === "stopping") return task;
        if (task.state !== "claimed" && task.state !== "running") {
          return yield* new TeamStoreTaskStateError({
            workspace: scope.workspace,
            room: scope.room,
            id,
            state: task.state,
            expected: "claimed|running",
          });
        }
        const updated = yield* updateTaskRow(
          scope,
          id,
          revision,
          taskBodyOf({ ...task, state: "stopping" }),
        );
        if (updated.length === 0) {
          return yield* new TeamStoreTaskRevisionConflictError({
            workspace: scope.workspace,
            room: scope.room,
            id,
            revision,
            actual: task.revision,
          });
        }
        return { ...task, state: "stopping" as const, revision: updated[0]!.revision };
      }),
    );
  });

  const readTask = Effect.fn("TeamStore.readTask")(function* (scope: TeamScope, id: string) {
    return yield* loadTask(scope, id);
  });

  const reassignTask = Effect.fn("TeamStore.reassignTask")(function* (
    scope: TeamScope,
    id: string,
    revision: number,
    member: string,
  ) {
    return yield* sql.withTransaction(
      Effect.gen(function* () {
        const task = yield* loadTask(scope, id);
        if (task.revision !== revision) {
          return yield* new TeamStoreTaskRevisionConflictError({
            workspace: scope.workspace,
            room: scope.room,
            id,
            revision,
            actual: task.revision,
          });
        }
        // Reassignment never runs beside an active writer; the old run must be stopped first.
        if (task.state !== "queued" && task.state !== "failed" && task.state !== "blocked") {
          return yield* new TeamStoreTaskStateError({
            workspace: scope.workspace,
            room: scope.room,
            id,
            state: task.state,
            expected: "queued|failed|blocked",
          });
        }
        const nextAttempt = task.attempt + 1;
        yield* postEvent(
          scope,
          `assign:${id}:${nextAttempt}`,
          encodeAssignBody(id, task.member, member, nextAttempt),
        );
        const next: TaskRecord = {
          ...task,
          member,
          attempt: nextAttempt,
          state: "queued",
          artifact: null,
          error: null,
        };
        const updated = yield* updateTaskRow(scope, id, revision, taskBodyOf(next));
        if (updated.length === 0) {
          return yield* new TeamStoreTaskRevisionConflictError({
            workspace: scope.workspace,
            room: scope.room,
            id,
            revision,
            actual: task.revision,
          });
        }
        return { ...next, revision: updated[0]!.revision };
      }),
    );
  });

  const setPaused = Effect.fn("TeamStore.setPaused")(function* (scope: TeamScope, paused: boolean) {
    return yield* sql.withTransaction(
      paused
        ? sql`
            INSERT INTO yc_event (workspace, room, id, body)
            VALUES (${scope.workspace}, ${scope.room}, ${PAUSE_EVENT_ID}, ${PAUSE_BODY})
            ON CONFLICT(workspace, room, id) DO NOTHING`
        : sql`
            DELETE FROM yc_event
            WHERE workspace = ${scope.workspace} AND room = ${scope.room} AND id = ${PAUSE_EVENT_ID}`,
    );
  });

  const isPaused = Effect.fn("TeamStore.isPaused")(function* (scope: TeamScope) {
    const rows = yield* sql<{ readonly id: string }>`
      SELECT id FROM yc_event
      WHERE workspace = ${scope.workspace} AND room = ${scope.room} AND id = ${PAUSE_EVENT_ID}`;
    return rows.length > 0;
  });

  const readDeliveries = Effect.fn("TeamStore.readDeliveries")(function* (scope: TeamScope) {
    const rows = yield* sql<{
      readonly msg: string;
      readonly member: string;
      readonly attempt: number;
      readonly command: string;
      readonly state: string;
      readonly run: string | null;
    }>`
      SELECT msg, member, attempt, command, state, run FROM yc_delivery
      WHERE workspace = ${scope.workspace} AND room = ${scope.room}
      ORDER BY msg, member, attempt`;
    return yield* Effect.forEach(
      rows,
      (row) =>
        Effect.gen(function* () {
          const key: Attempt = {
            workspace: scope.workspace,
            room: scope.room,
            message: row.msg,
            member: row.member,
            attempt: row.attempt,
            revision: 0,
          };
          const record = yield* readDeliveryRecord(key, row.command);
          return {
            key,
            command: row.command,
            state: row.state as DeliveryState,
            run: row.run,
            input: record.input,
            branch: record.branch,
            worktreePath: record.worktreePath,
            toolOverrides: record.toolOverrides,
          };
        }),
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
    readRequestState,
    markDelivered,
    reserve,
    deliveryState,
    claim,
    record,
    recover,
    createTasks,
    readTasks,
    activeTaskCount,
    claimTask,
    startTask,
    finishTask,
    failTask,
    cancelTask,
    reviewTask,
    claimTaskAndReserve,
    stopTask,
    readTask,
    reassignTask,
    setPaused,
    isPaused,
    readDeliveries,
  });
});

export const layer = Layer.effect(TeamStore, make);
