import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Schema from "effect/Schema";
import * as SqlClient from "effect/sql/SqlClient";
import * as SqlError from "effect/sql/SqlError";
import type { ThreadManagementSendInput } from "../orchestration-v2/ThreadManagementService.ts";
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

export class TeamStoreNotFoundError extends Schema.TaggedError<TeamStoreNotFoundError>()(
  "TeamStoreNotFoundError",
  { workspace: Schema.String },
) {
  override get message(): string {
    return `Team workspace ${this.workspace} is not configured.`;
  }
}

export type TeamStoreError =
  | TeamStoreVersionConflictError
  | TeamStoreRequestConflictError
  | TeamStoreNotFoundError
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
    /** Claims one delivery attempt once; implemented by the delivery task (B8). */
    readonly claim: (key: Attempt) => Effect.Effect<Ticket | null, TeamStoreError>;
    /** Records the run id and state for a claimed attempt; implemented by the delivery task (B8). */
    readonly record: (
      key: Attempt,
      runId: string,
      state: string,
    ) => Effect.Effect<void, TeamStoreError>;
    /** Replays unacknowledged attempts after a restart; implemented by the recovery task (B11). */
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

  const claim = Effect.fn("TeamStore.claim")(function* (_key: Attempt) {
    return yield* Effect.die(new Error("TeamStore.claim is implemented by the delivery task (B8)"));
  });
  const record = Effect.fn("TeamStore.record")(function* (
    _key: Attempt,
    _runId: string,
    _state: string,
  ) {
    return yield* Effect.die(
      new Error("TeamStore.record is implemented by the delivery task (B8)"),
    );
  });
  const recover = Effect.fn("TeamStore.recover")(function* (_scope: TeamScope) {
    return yield* Effect.die(
      new Error("TeamStore.recover is implemented by the recovery task (B11)"),
    );
  });

  return TeamStore.of({
    decide,
    post,
    saveDraft,
    saveRoster,
    setup,
    pendingRequest,
    claim,
    record,
    recover,
  });
});

export const layer = Layer.effect(TeamStore, make);
