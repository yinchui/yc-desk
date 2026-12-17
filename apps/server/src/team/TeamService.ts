import {
  acceptScope,
  CommandId,
  decodeDeskActionBody,
  type DeskDiscussInput,
  type DeskDiscussResult,
  DeskRoster,
  DeskSetupSnapshot,
  DeskTaskSnapshot,
  MessageId,
  ProjectId,
  validRoster,
  type DeskCommand,
  type DeskCursor,
  type DeskError,
  type DeskEvent,
  type DeskPolicySnapshot,
  type DeskReceipt,
  type DeskSetupQuery,
  type DeskTaskApproval,
  type EnvironmentId,
  type ModelSelection,
  type Roster,
} from "@t3tools/contracts";
import * as Context from "effect/Context";
import * as Clock from "effect/Clock";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Predicate from "effect/Predicate";
import * as PubSub from "effect/PubSub";
import * as Ref from "effect/Ref";
import * as Schedule from "effect/Schedule";
import * as Schema from "effect/Schema";
import * as Semaphore from "effect/Semaphore";
import * as SqlClient from "effect/sql/SqlClient";
import * as Stream from "effect/Stream";

import { ServerEnvironmentIdentity } from "../environment/ServerEnvironment.ts";
import { ProjectStoreV2 } from "../orchestration-v2/ProjectStore.ts";
import { ProviderRegistry } from "../provider/ProviderRegistry.ts";
import * as AdvisorSession from "./AdvisorSession.ts";
import { routerThreadId, workspaceKey } from "./Delivery.ts";
import { sortClaims } from "./FileClaims.ts";
import { listLocalCandidates } from "./LocalProvider.ts";
import * as PolicyStore from "./PolicyStore.ts";
import { validateGraph } from "./ReadyTasks.ts";
import * as Recovery from "./Recovery.ts";
import { expandAll, route } from "./Route.ts";
import * as RouterSession from "./RouterSession.ts";
import * as Scheduler from "./Scheduler.ts";
import { validateBreakdown } from "./Scheduler.ts";
import * as TeamRelay from "./TeamRelay.ts";
import * as TeamStore from "./TeamStore.ts";
import * as ThreadBridge from "./ThreadBridge.ts";

/** What the authenticated connection contributes; never a client-supplied field. */
export type DeskSessionContext = {
  /** The server-issued session id; the proof behind the `user` actor for policy calls. */
  readonly sessionId: string;
  /** True only for the identified local YC Desk desktop session (`desktop-bootstrap`). */
  readonly local: boolean;
  /** True when the session holds the scope this call requires. */
  readonly allowed: boolean;
};

export class TeamService extends Context.Service<
  TeamService,
  {
    readonly command: (
      input: DeskCommand,
      context: DeskSessionContext,
    ) => Effect.Effect<DeskReceipt, DeskError>;
    readonly subscribe: (
      input: DeskCursor,
      context: DeskSessionContext,
    ) => Stream.Stream<DeskEvent, DeskError>;
    /** The workspace/room snapshot that rehydrates the client after a reload. */
    readonly setup: (
      input: DeskSetupQuery,
      context: DeskSessionContext,
    ) => Effect.Effect<DeskSetupSnapshot, DeskError>;
    /** Read-only team-design discussion with one explicitly chosen local advisor. */
    readonly discuss: (
      input: DeskDiscussInput,
      context: DeskSessionContext,
    ) => Effect.Effect<DeskDiscussResult, DeskError>;
  }
>()("t3/team/TeamService") {}

const deskErrorValue = (code: string, message: string): DeskError => ({ code, message });

const deskFailure = (code: string, message: string): Effect.Effect<never, DeskError> =>
  Effect.fail(deskErrorValue(code, message));

/** Receipt rows live in yc_event under this id prefix and never reach event replay. */
const RECEIPT_PREFIX = "receipt:";

type StoredReceipt = { readonly canonical: string; readonly receipt: DeskReceipt | null };

const parseReceipt = (raw: string): StoredReceipt | null => {
  let value: unknown;
  try {
    value = JSON.parse(raw) as unknown;
  } catch {
    return null;
  }
  if (typeof value !== "object" || value === null || Array.isArray(value)) return null;
  const record = value as Record<string, unknown>;
  if (typeof record.canonical !== "string") return null;
  if (record.receipt === undefined) return { canonical: record.canonical, receipt: null };
  if (typeof record.receipt !== "object" || record.receipt === null) return null;
  const receipt = record.receipt as Record<string, unknown>;
  if (typeof receipt.id !== "string" || typeof receipt.revision !== "number") return null;
  return { canonical: record.canonical, receipt: { id: receipt.id, revision: receipt.revision } };
};

/** The shadow workspace a command body names, or null when the body names none. */
const workspaceFieldInBody = (body: unknown): string | null => {
  if (typeof body !== "object" || body === null || Array.isArray(body)) return null;
  const value = (body as Record<string, unknown>).workspace;
  return typeof value === "string" ? value : null;
};

const messageOf = (error: unknown): string =>
  error instanceof Error ? error.message : "Team command failed.";

/** Every internal failure maps to a DeskError; the wire never sees store tags. */
const codeOf = (error: unknown): string => {
  if (
    Predicate.isTagged(error, "TeamStoreVersionConflictError") ||
    Predicate.isTagged(error, "TeamStoreTaskRevisionConflictError")
  ) {
    return "revision";
  }
  if (
    Predicate.isTagged(error, "TeamStoreRequestConflictError") ||
    Predicate.isTagged(error, "TeamStoreEventConflictError") ||
    Predicate.isTagged(error, "TeamStoreTaskConflictError") ||
    Predicate.isTagged(error, "TeamRelayConflictError") ||
    Predicate.isTagged(error, "PolicyStoreApprovalConflictError")
  ) {
    return "conflict";
  }
  if (
    Predicate.isTagged(error, "TeamStoreNotFoundError") ||
    Predicate.isTagged(error, "TeamStoreTaskNotFoundError")
  ) {
    return "not-found";
  }
  if (
    Predicate.isTagged(error, "TeamStoreTaskStateError") ||
    Predicate.isTagged(error, "TeamStoreTaskCorruptError") ||
    Predicate.isTagged(error, "TeamStoreCorruptDeliveryError") ||
    Predicate.isTagged(error, "PolicyStoreInvalidPolicyError")
  ) {
    return "state";
  }
  if (Predicate.isTagged(error, "RecoveryReassignNotStoppedError")) return "stopping";
  if (
    Predicate.isTagged(error, "PolicyStoreNotUserError") ||
    Predicate.isTagged(error, "PolicyStoreInvalidLevelError") ||
    Predicate.isTagged(error, "PolicyStoreMissingDeadlineError") ||
    Predicate.isTagged(error, "RecoveryNotAuthorizedError")
  ) {
    return "policy";
  }
  if (Predicate.isTagged(error, "SchedulerValidationError")) return "graph";
  if (Predicate.isTagged(error, "ThreadBridgeOwnershipError")) return "scope";
  if (Predicate.isTagged(error, "ParseError")) return "body";
  return "internal";
};

const isDeskError = (error: unknown): error is DeskError =>
  typeof error === "object" &&
  error !== null &&
  "code" in error &&
  typeof (error as { readonly code: unknown }).code === "string" &&
  "message" in error &&
  typeof (error as { readonly message: unknown }).message === "string";

const toDeskError = (error: unknown): DeskError =>
  isDeskError(error) ? error : deskErrorValue(codeOf(error), messageOf(error));

const parseJson = (raw: string): unknown => {
  try {
    return JSON.parse(raw) as unknown;
  } catch {
    return null;
  }
};

const kindOf = (id: string, raw: string): string => {
  const parsed = parseJson(raw);
  if (parsed !== null && typeof parsed === "object" && !Array.isArray(parsed)) {
    const type = (parsed as Record<string, unknown>).type;
    if (typeof type === "string") return type;
  }
  return id.startsWith("approve:") ? "approve" : "event";
};

const decodeEventBody = Schema.decodeUnknownSync(Schema.Json);
const decodeRosterUnknown = Schema.decodeUnknownSync(DeskRoster);
const encodeJsonString = Schema.encodeSync(Schema.fromJsonString(Schema.Unknown));

/** How often the live publisher scans scopes with active subscribers. */
const SCAN_INTERVAL = "100 millis";
/** Persistent scan failures are logged at most once per window, not every tick. */
const SCAN_ERROR_LOG_INTERVAL_MS = 30_000;
/** How long an auto-routing decision may take before the post records without delivery. */
const DESK_ROUTER_TIMEOUT_MS = 60_000;

/** A queued task's approval window: the client approves with the snapshot fields before expiry. */
const APPROVAL_TTL_MS = 10 * 60_000;

/**
 * A canonical, key-order-insensitive identity for a decoded command body: a retry whose
 * body reorders keys or smuggles extra fields decodes to the same value and replays the
 * original receipt instead of conflicting.
 */
export const stableStringify = (value: unknown): string => {
  const sort = (item: unknown): unknown => {
    if (Array.isArray(item)) return item.map(sort);
    if (typeof item === "object" && item !== null) {
      return Object.fromEntries(
        Object.keys(item)
          .sort()
          .map((key) => [key, sort((item as Record<string, unknown>)[key])]),
      );
    }
    return item;
  };
  return JSON.stringify(sort(value));
};

const make = Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;
  const store = yield* TeamStore.TeamStore;
  const bridge = yield* ThreadBridge.ThreadBridge;
  const scheduler = yield* Scheduler.Scheduler;
  const schedulerRuntime = yield* Scheduler.SchedulerRuntime;
  const recovery = yield* Recovery.Recovery;
  const policy = yield* PolicyStore.PolicyStore;
  const router = yield* RouterSession.RouterSession;
  const advisor = yield* AdvisorSession.AdvisorSession;
  const relay = yield* TeamRelay.TeamRelay;
  const providers = yield* ProviderRegistry;
  const projects = yield* ProjectStoreV2;
  const identity = yield* ServerEnvironmentIdentity;

  // One live bus per TeamService instance; publication serializes so the seq
  // watermark never skips a committed row (single-writer SQLite commits in seq order).
  const events = yield* PubSub.unbounded<DeskEvent>();

  // Per-scope tail publisher state: command completion and the background scan advance one
  // watermark, so every writer's row reaches active subscribers once (restart republishes
  // are dropped by the live seq filter; the deferral owners live in runtimeLayer.ts).
  type ScopeRegistration = {
    readonly workspace: string;
    readonly room: string;
    readonly projectId: string;
    readonly watermark: Ref.Ref<number>;
    /** Serializes every scan of this scope so the watermark never regresses or splits. */
    readonly lock: Semaphore.Semaphore;
  };
  const scopeRegistrations = new Map<string, ScopeRegistration>();
  const scopeKey = (workspace: string, room: string) => `${workspace}\u0000${room}`;
  /** Creation itself is atomic so concurrent subscribers share one watermark. */
  const registryMutex = yield* Semaphore.make(1);
  const lastScanErrorLogged = yield* Ref.make(0);

  /** Logs a tail-scan failure at most once per SCAN_ERROR_LOG_INTERVAL_MS. */
  const logScanError = Effect.fn("TeamService.logScanError")(function* (error: unknown) {
    const now = yield* Clock.currentTimeMillis;
    const last = yield* Ref.get(lastScanErrorLogged);
    if (now - last < SCAN_ERROR_LOG_INTERVAL_MS) return;
    yield* Ref.set(lastScanErrorLogged, now);
    yield* Effect.logWarning("Desk event tail scan failed.", { cause: error });
  });

  const registrationFor = (workspace: string, room: string, projectId: string, floor: number) =>
    registryMutex.withPermit(
      Effect.suspend(() => {
        const key = scopeKey(workspace, room);
        const existing = scopeRegistrations.get(key);
        if (existing !== undefined) return Effect.succeed(existing);
        return Effect.gen(function* () {
          const watermark = yield* Ref.make(floor);
          const lock = yield* Semaphore.make(1);
          const registration: ScopeRegistration = {
            workspace,
            room,
            projectId,
            watermark,
            lock,
          };
          scopeRegistrations.set(key, registration);
          return registration;
        });
      }),
    );

  /** Publishes every committed row after the registration's watermark; receipts are skipped. */
  const scanRegistration = Effect.fn("TeamService.scanRegistration")(function* (
    registration: ScopeRegistration,
  ) {
    const watermark = yield* Ref.get(registration.watermark);
    const rows = yield* sql<{
      readonly seq: number;
      readonly id: string;
      readonly body: string;
    }>`SELECT seq, id, body FROM yc_event
         WHERE workspace = ${registration.workspace} AND room = ${registration.room}
           AND seq > ${watermark}
         ORDER BY seq`;
    for (const row of rows) {
      if (row.id.startsWith(RECEIPT_PREFIX)) continue;
      yield* PubSub.publish(events, eventOf(registration.projectId, registration.room, row));
    }
    const last = rows[rows.length - 1]?.seq;
    if (last !== undefined && last > watermark) {
      yield* Ref.set(registration.watermark, last);
    }
  });

  const eventOf = (
    projectId: string,
    room: string,
    row: { readonly seq: number; readonly id: string; readonly body: string },
  ): DeskEvent => {
    const parsed = parseJson(row.body);
    return {
      projectId,
      room,
      seq: row.seq,
      id: row.id,
      kind: kindOf(row.id, row.body),
      body: parsed === null ? row.body : decodeEventBody(parsed),
    };
  };

  /** Publishes every row committed after `floor` (the pre-command high water). */
  const publishNew = Effect.fn("TeamService.publishNew")(function* (
    scope: TeamStore.TeamScope,
    projectId: string,
    floor: number,
  ) {
    const registration = yield* registrationFor(scope.workspace, scope.room, projectId, floor);
    yield* registration.lock.withPermit(scanRegistration(registration));
  });

  const verifyProject = Effect.fn("TeamService.verifyProject")(function* (projectId: ProjectId) {
    const project = yield* projects.get(projectId);
    if (Option.isNone(project) || project.value.deletedAt !== null) {
      return yield* deskFailure("scope", `Project ${projectId} does not exist on this server.`);
    }
  });

  const userActor = (context: DeskSessionContext): PolicyStore.UserActor => ({
    kind: "user",
    auth: context.sessionId,
  });

  const readyInstanceIds = Effect.fn("TeamService.readyInstanceIds")(function* () {
    const listed = yield* listLocalCandidates(providers.getProviders);
    return new Set(
      listed
        .filter((candidate) => candidate.availability === "ready")
        .map((candidate) => candidate.instanceId),
    );
  });

  /** The first ready local candidate's first model; null when none is ready. */
  const defaultModelSelection = Effect.fn("TeamService.defaultModelSelection")(function* () {
    const listed = yield* listLocalCandidates(providers.getProviders);
    const ready = listed.find(
      (candidate) => candidate.availability === "ready" && candidate.models.length > 0,
    );
    return ready === undefined
      ? null
      : ({ instanceId: ready.instanceId, model: ready.models[0]!.slug } satisfies ModelSelection);
  });

  const decodeStoredRoster = (raw: string | null): Roster | null => {
    if (raw === null) return null;
    try {
      return decodeRosterUnknown(parseJson(raw));
    } catch {
      return null;
    }
  };

  /** The stored policy scope, read defensively: an unset or damaged record falls back to C/1. */
  const policySnapshotOf = (raw: string | null): DeskPolicySnapshot => {
    const fallback: DeskPolicySnapshot = { mode: "C", level: 1 };
    if (raw === null) return fallback;
    const value = parseJson(raw);
    if (typeof value !== "object" || value === null || Array.isArray(value)) return fallback;
    const record = value as Record<string, unknown>;
    const mode = record.mode === "B" || record.mode === "C" ? record.mode : fallback.mode;
    const level =
      typeof record.level === "number" &&
      Number.isInteger(record.level) &&
      record.level >= 0 &&
      record.level <= 4
        ? record.level
        : fallback.level;
    return { mode, level };
  };

  /** One request row projected as the snapshot's parked-request shape. */
  const requestSnapshot = (row: {
    readonly id: string;
    readonly body: string;
    readonly room: string;
  }) => {
    const value = parseJson(row.body);
    const prompt =
      value !== null && typeof value === "object" && !Array.isArray(value)
        ? (value as Record<string, unknown>).text
        : null;
    return { id: row.id, prompt: typeof prompt === "string" ? prompt : "", room: row.room };
  };

  /** The still-parked request (newest first); its body is the recorded DeskPostBody. */
  const pendingSnapshot = Effect.fn("TeamService.pendingSnapshot")(function* (workspace: string) {
    const rows = yield* sql<{ readonly id: string; readonly body: string; readonly room: string }>`
      SELECT id, body, room FROM yc_request
      WHERE workspace = ${workspace} AND state = 'pending'
      ORDER BY rowid DESC LIMIT 1`;
    const row = rows[0];
    if (row === undefined) return null;
    return requestSnapshot(row);
  });

  /**
   * The confirmed parked request still awaiting team delivery in this room. The durable
   * delivered marker (state 'delivered', written only after a real delivery success) is the
   * only exclusion, so a crash in any window before the marker still exposes the row and a
   * retry re-delivers through the stable anchor exactly once.
   */
  const teamReadySnapshot = Effect.fn("TeamService.teamReadySnapshot")(function* (
    workspace: string,
    room: string,
  ) {
    const rows = yield* sql<{ readonly id: string; readonly body: string; readonly room: string }>`
      SELECT id, body, room FROM yc_request
      WHERE workspace = ${workspace} AND room = ${room} AND state = 'team-ready'
      ORDER BY rowid DESC LIMIT 1`;
    const row = rows[0];
    if (row === undefined) return null;
    return requestSnapshot(row);
  });

  const taskSnapshotOf = (task: TeamStore.TaskRecord): DeskTaskSnapshot => ({
    id: task.id,
    title: task.title,
    member: task.member,
    deps: [...task.deps],
    reviewer: task.reviewer,
    files: task.files.map((claim) => ({ path: claim.path, write: claim.write })),
    state: task.state,
    attempt: task.attempt,
    revision: task.revision,
    artifact: task.artifact,
    error: task.error,
    approval: null,
  });

  // The exact digest/plan the scheduler's next claim evaluates, plus a fresh expiry:
  // only a real "ask" verdict on a queued/blocked task exposes an approval.
  const taskApprovalOf = Effect.fn("TeamService.taskApprovalOf")(function* (
    scope: TeamStore.TeamScope,
    task: TeamStore.TaskRecord,
    roster: Roster | null,
  ) {
    if (task.state !== "queued" && task.state !== "blocked") return null;
    const member = roster?.members.find((entry) => entry.id === task.member) ?? null;
    const now = yield* Clock.currentTimeMillis;
    const provider = yield* schedulerRuntime.providerCapability(member?.instance ?? "");
    const evaluation = yield* policy.evaluate({
      workspace: scope.workspace,
      room: scope.room,
      level: member?.level ?? 1,
      write: task.files.some((claim) => claim.write),
      sensitive: false,
      planned: true,
      taskId: task.id,
      attempt: task.attempt,
      actionDigest: `${task.id}:${task.attempt}`,
      planVersion: 1,
      provider,
      now,
      executing: false,
    });
    if (evaluation.verdict !== "ask") return null;
    return {
      actionDigest: `${task.id}:${task.attempt}`,
      planVersion: 1,
      expiresAt: now + APPROVAL_TTL_MS,
    } satisfies DeskTaskApproval;
  });

  const taskSnapshots = Effect.fn("TeamService.taskSnapshots")(function* (
    scope: TeamStore.TeamScope,
    tasks: readonly TeamStore.TaskRecord[],
    roster: Roster | null,
  ) {
    return yield* Effect.forEach(
      tasks,
      (task) =>
        Effect.gen(function* () {
          const approval = yield* taskApprovalOf(scope, task, roster);
          return { ...taskSnapshotOf(task), approval };
        }),
      { discard: false },
    );
  });

  const memberRefs = (roster: Roster) =>
    roster.members.map((member) => ({
      id: member.id,
      instance: member.instance,
      level: member.level,
    }));

  const currentRevision = (workspace: string) =>
    store.setup(workspace).pipe(Effect.map((record) => record?.revision ?? 0));

  const requireTeam = Effect.fn("TeamService.requireTeam")(function* (workspace: string) {
    const record = yield* store.setup(workspace);
    if (record === undefined || record.mode !== "team") {
      return yield* deskFailure("state", `Workspace ${workspace} has no confirmed team.`);
    }
    return record;
  });

  /**
   * Auto-routing: a post with `auto` and no structured target asks the dedicated plan +
   * approval-required router thread for picks; an unavailable router, an ambiguous answer
   * or a timeout waits for the user (null) instead of guessing recipients.
   */
  const autoRoutePicks = Effect.fn("TeamService.autoRoutePicks")(function* (
    input: DeskCommand,
    body: { readonly text: string; readonly modelSelection?: ModelSelection | undefined },
    roster: Roster,
    scope: TeamStore.TeamScope,
    environmentId: EnvironmentId,
    projectId: ProjectId,
  ) {
    const selection = body.modelSelection ?? (yield* defaultModelSelection());
    if (selection === null) return null;
    const threadId = routerThreadId(scope.workspace, scope.room);
    const ensured = yield* bridge
      .ensureRouterThread({
        environmentId,
        workspace: scope.workspace,
        room: scope.room,
        projectId,
        modelSelection: selection,
        branch: null,
        worktreePath: null,
        createdBy: "user",
        creationSource: "web",
      })
      .pipe(Effect.orElseSucceed(() => null));
    if (ensured === null) return null;
    return yield* router.route(
      { roster, to: [], auto: true, text: body.text },
      {
        projectId,
        threadId,
        commandId: CommandId.make(`command:desk:route:${encodeURIComponent(input.requestId)}`),
        messageId: MessageId.make(`message:desk:route:${encodeURIComponent(input.requestId)}`),
        modelSelection: selection,
        createdBy: "user",
        creationSource: "web",
        timeoutMs: DESK_ROUTER_TIMEOUT_MS,
      },
    );
  });

  const claimsKey = (claims: readonly { readonly path: string; readonly write: boolean }[]) =>
    sortClaims([...claims])
      .map((claim) => `${claim.write ? "w" : "r"}:${claim.path}`)
      .join("\u0000");

  const dispatch = Effect.fn("TeamService.dispatch")(function* (
    input: DeskCommand,
    context: DeskSessionContext,
    scope: TeamStore.TeamScope,
    environmentId: EnvironmentId,
  ) {
    const workspace = scope.workspace;
    const receipt = () =>
      currentRevision(workspace).pipe(
        Effect.map((revision) => ({ id: input.requestId, revision }) satisfies DeskReceipt),
      );

    switch (input.action) {
      case "draft": {
        const body = yield* decodeDeskActionBody("draft", input.body).pipe(
          Effect.mapError(toDeskError),
        );
        // Only the draft moves; a discussion session never receives execution authority.
        yield* store.saveDraft(
          workspace,
          input.revision,
          encodeJsonString({
            targets: body.targets,
            candidates: body.candidates,
            draft: body.draft,
            discuss: body.discuss,
          }),
        );
        return yield* receipt();
      }
      case "choose": {
        const body = yield* decodeDeskActionBody("choose", input.body).pipe(
          Effect.mapError(toDeskError),
        );
        if (body.choice === "confirm") {
          if (body.roster === undefined) {
            return yield* deskFailure("roster", "Confirm requires a roster.");
          }
          // Never allow an invalid roster confirm: validity is checked against the live
          // ready instance ids before `decide` is reachable.
          const ready = yield* readyInstanceIds();
          if (!validRoster(body.roster, ready)) {
            return yield* deskFailure(
              "roster",
              "The roster is not valid against the ready local provider instances.",
            );
          }
          const rosterJson = encodeJsonString(body.roster);
          const record = yield* store.setup(workspace);
          // The crash-window probe compares the persisted roster semantically (key order in
          // stored JSON may differ), so an interrupted saveRoster+decide continues instead
          // of failing on the bumped revision.
          const storedRoster = record === undefined ? null : decodeStoredRoster(record.roster);
          if (
            record !== undefined &&
            storedRoster !== null &&
            stableStringify(storedRoster) === stableStringify(body.roster)
          ) {
            // The roster write of an interrupted earlier attempt is already durable:
            // continue the confirm from the current revision instead of failing on the
            // bumped revision (crash window between saveRoster and decide).
            yield* store.decide(workspace, record.revision, "confirm");
          } else {
            yield* store.saveRoster(workspace, input.revision, rosterJson);
            yield* store.decide(workspace, input.revision + 1, "confirm");
          }
        } else {
          yield* store.decide(workspace, input.revision, body.choice);
        }
        return yield* receipt();
      }
      case "post": {
        const body = yield* decodeDeskActionBody("post", input.body).pipe(
          Effect.mapError(toDeskError),
        );
        const hasBreakdown = body.tasks !== undefined;
        // The parked-request delivery anchor: the post must name an existing same-workspace,
        // same-room request row still awaiting team delivery. A fresh retry requestId carries
        // the same anchor, while the delivery identity derives from it (see the message id
        // below), so sent-at-most-once holds across retries.
        if (body.deliveryFrom !== undefined) {
          const parked = yield* store.readRequestState(workspace, body.deliveryFrom);
          if (parked === undefined || parked.state !== "team-ready" || parked.room !== scope.room) {
            return yield* deskFailure(
              "state",
              `Parked request ${body.deliveryFrom} is not awaiting team delivery in room ${scope.room}.`,
            );
          }
        }
        const record = yield* store.setup(workspace);
        const roster =
          record === undefined || record.mode !== "team" ? null : decodeStoredRoster(record.roster);
        // Deterministic breakdown validation runs BEFORE the request is recorded, so a bad
        // graph surfaces as a DeskError, the pending receipt is cleaned up, and a corrected
        // retry with the same requestId re-runs instead of conflicting with a parked request.
        if (hasBreakdown) {
          if (body.tasks.length === 0) {
            return yield* deskFailure("plan", "A post with tasks must include at least one task.");
          }
          const allowed =
            roster === null
              ? [
                  ...new Set(
                    body.tasks.flatMap((task) => [
                      task.member,
                      ...(task.reviewer === null ? [] : [task.reviewer]),
                    ]),
                  ),
                ]
              : roster.members.map((member) => member.id);
          const problem = validateBreakdown(
            body.tasks.map((task) => ({
              id: task.id,
              title: task.title,
              member: task.member,
              deps: task.deps,
              reviewer: task.reviewer,
              files: task.files,
            })),
            allowed,
          );
          if (problem !== null) {
            return yield* deskFailure("graph", `Task breakdown is invalid: ${problem}.`);
          }
        }
        // The request is recorded first; transient delivery failures never undo it and the
        // original delivery rows recover later (Recovery.recover).
        const state = yield* store.post(scope, input.requestId, encodeJsonString(body));
        // A retry of a post whose request row was recorded but whose receipt never stored
        // (a crash between the write and the reply) still runs the delivery path; the
        // reserve/claim dedupe keeps it a no-op when the first attempt already delivered.
        if (state === "replayed" && (record === undefined || record.mode !== "team")) {
          return yield* receipt();
        }
        if (record === undefined || record.mode !== "team") {
          // `new` only parks the request; `solo` keeps the existing single-person path.
          return yield* receipt();
        }
        if (roster === null) {
          return yield* deskFailure("state", `Workspace ${workspace} has no valid roster.`);
        }
        const memberIds = roster.members.map((member) => member.id);
        const resolved = route({
          members: memberIds,
          to: expandAll(body.to, memberIds),
          leader: roster.leader,
          auto: body.auto,
          picks: [],
        });
        const projectId = ProjectId.make(input.projectId);
        // A task breakdown names its own workers, so it bypasses recipient routing; plain
        // posts resolve recipients (or wait for the user via auto-routing), never broadcast.
        const targets = hasBreakdown
          ? (resolved ?? [])
          : (resolved ??
            (body.auto && body.to.length === 0 && roster.leader === null
              ? yield* autoRoutePicks(input, body, roster, scope, environmentId, projectId)
              : null));
        if (!hasBreakdown && targets === null) return yield* receipt();
        const recipients = targets ?? [];
        const modelSelection = body.modelSelection ?? (yield* defaultModelSelection());
        if (modelSelection === null) return yield* receipt();
        if (hasBreakdown) {
          // The validated breakdown dispatches as a task graph (planner skipped, policy and
          // file leases still enforced). Deterministic graph errors (e.g. a createTasks id
          // conflict) propagate: the recorded request is still pending and never delivered,
          // so it is removed and a corrected retry can re-run.
          const outcome = yield* scheduler
            .dispatch({
              scope,
              text: body.text,
              requestId: input.requestId,
              members: memberRefs(roster),
              leader: roster.leader,
              environmentId,
              projectId,
              modelSelection,
              branch: null,
              worktreePath: null,
              createdBy: "user",
              creationSource: "web",
              plannedTasks: body.tasks,
            })
            .pipe(
              Effect.map(() => ({ kind: "ok" as const })),
              Effect.catch((error) => Effect.succeed({ kind: "error" as const, error })),
            );
          if (outcome.kind === "error") {
            yield* sql`
              DELETE FROM yc_request
              WHERE workspace = ${workspace} AND room = ${scope.room}
                AND id = ${input.requestId} AND state = 'pending'`.pipe(
              Effect.catch(() => Effect.void),
            );
            return yield* Effect.fail(toDeskError(outcome.error));
          }
          if (body.deliveryFrom !== undefined) {
            yield* store.markDelivered(workspace, scope.room, body.deliveryFrom);
          }
          return yield* receipt();
        }
        // Note: simple posts deliver to every resolved recipient, while Scheduler's own
        // direct path targets only the leader/single member; and isSimple's <=200-char
        // '?' heuristic classifies the text as a read-only direct delivery (B9's rule) —
        // a short imperative question could pass as "simple". C13+ may refine the heuristic.
        const postEvent = (outcome: Scheduler.DispatchResult | null) =>
          outcome !== null && outcome.kind === "graph" && outcome.started.length === 0
            ? store
                .postEvent(
                  scope,
                  `post:${input.requestId}`,
                  encodeJsonString({
                    type: "post",
                    message: `post:${input.requestId}`,
                    text: body.text,
                    createdBy: "user",
                  }),
                )
                .pipe(Effect.ignore)
            : Effect.void;
        if (Scheduler.isSimple(body.text)) {
          const delivery = Effect.forEach(
            recipients,
            (member) =>
              bridge.deliver({
                environmentId,
                workspace,
                room: scope.room,
                // The stable anchor keeps the delivery identity independent of the retry
                // requestId, so fresh ids still dedupe through reserve/claim.
                message:
                  body.deliveryFrom === undefined
                    ? `post:${input.requestId}`
                    : `post:deliver:${body.deliveryFrom}`,
                text: body.text,
                member,
                attempt: 1,
                projectId,
                modelSelection,
                branch: null,
                worktreePath: null,
                createdBy: "user",
                creationSource: "web",
              }),
            { discard: false },
          ).pipe(Effect.asVoid);
          if (body.deliveryFrom === undefined) {
            yield* delivery.pipe(
              Effect.catch(() =>
                Effect.logWarning(
                  "Team post recorded but delivery failed; recovery will reconcile.",
                ),
              ),
            );
          } else {
            // A parked-request delivery must never fake success: the failure propagates, the
            // row stays team-ready, and the client's deliveryPending banner stays retryable.
            yield* delivery.pipe(Effect.mapError(toDeskError));
            yield* store.markDelivered(workspace, scope.room, body.deliveryFrom);
          }
        } else {
          const dispatch = scheduler.dispatch({
            scope,
            text: body.text,
            requestId: input.requestId,
            members: memberRefs(roster),
            leader: roster.leader,
            environmentId,
            projectId,
            modelSelection,
            branch: null,
            worktreePath: null,
            createdBy: "user",
            creationSource: "web",
            // Auto-routing picks own the manual breakdown instead of members[0].
            recipients,
          });
          if (body.deliveryFrom === undefined) {
            yield* dispatch.pipe(
              Effect.tap((outcome) => postEvent(outcome)),
              Effect.catch(() =>
                Effect.logWarning(
                  "Team post recorded but delivery failed; recovery will reconcile.",
                ),
              ),
            );
          } else {
            const outcome = yield* dispatch.pipe(Effect.mapError(toDeskError));
            yield* postEvent(outcome);
            yield* store.markDelivered(workspace, scope.room, body.deliveryFrom);
          }
        }
        return yield* receipt();
      }
      case "assign": {
        const body = yield* decodeDeskActionBody("assign", input.body).pipe(
          Effect.mapError(toDeskError),
        );
        const record = yield* requireTeam(workspace);
        const roster = decodeStoredRoster(record.roster);
        if (roster === null) {
          return yield* deskFailure("state", `Workspace ${workspace} has no valid roster.`);
        }
        // Same-room member validation: only a confirmed roster member can be assigned to.
        if (!roster.members.some((member) => member.id === body.memberId)) {
          return yield* deskFailure(
            "member",
            `Member ${body.memberId} is not in the confirmed roster of room ${scope.room}.`,
          );
        }
        const task = yield* store.readTask(scope, body.taskId);
        // Graph validation of the proposed edit fails closed before any persistence.
        const tasks = yield* store.readTasks(scope);
        const graphProblem = yield* Effect.try({
          try: () => {
            validateGraph(
              tasks.map((row) => ({
                id: row.id,
                deps: row.id === body.taskId ? body.deps : row.deps,
              })),
            );
            return null;
          },
          catch: (cause) => (cause as Error).message,
        });
        if (graphProblem !== null) {
          return yield* deskFailure("graph", `Task graph is invalid: ${graphProblem}.`);
        }
        // The B9 store reassigns the member only; other fields are immutable per task.
        if (
          claimsKey(task.files) !== claimsKey(body.files) ||
          task.deps.join("\u0000") !== body.deps.join("\u0000") ||
          task.reviewer !== body.reviewer
        ) {
          return yield* deskFailure(
            "immutable",
            `Task ${body.taskId} fields besides its member are immutable once created.`,
          );
        }
        const projectId = ProjectId.make(input.projectId);
        // A reassignment bumps the routing version so an in-flight auto decision is discarded.
        yield* router.invalidate();
        if (task.state === "claimed" || task.state === "running" || task.state === "stopping") {
          // Stop the old attempt's writes before reassigning; the store still requires the
          // stop to be terminal before the reassignment commits.
          yield* recovery.cancel({
            scope,
            environmentId,
            projectId,
            taskId: body.taskId,
          });
        }
        // Task-scoped actions resolve the task revision server-side: the client's revision
        // field names the workspace revision and cannot track task revisions, so requiring
        // it would deterministically fail every real assignment.
        const current = yield* store.readTask(scope, body.taskId);
        yield* recovery.reassign({
          scope,
          environmentId,
          projectId,
          taskId: body.taskId,
          revision: current.revision,
          member: body.memberId,
        });
        yield* revalidateQueue(scope, environmentId, projectId);
        return yield* receipt();
      }
      case "approve": {
        const record = yield* requireTeam(workspace);
        const body = yield* decodeDeskActionBody("approve", input.body).pipe(
          Effect.mapError(toDeskError),
        );
        // Only the authenticated user actor can approve; the body never carries an actor.
        // The approval must match the live pending-approval projection: a fabricated or
        // stale digest/plan/expiry never grants anything.
        const task = yield* store.readTask(scope, body.taskId);
        if (task.attempt !== body.attempt) {
          return yield* deskFailure(
            "stale",
            `Task ${body.taskId} is at attempt ${task.attempt}, not ${body.attempt}; re-read before approving.`,
          );
        }
        const roster = decodeStoredRoster(record.roster);
        const expected = yield* taskApprovalOf(scope, task, roster);
        if (expected === null) {
          return yield* deskFailure(
            "stale",
            `Task ${body.taskId} is not awaiting approval; re-read the snapshot.`,
          );
        }
        if (
          body.actionDigest !== expected.actionDigest ||
          body.planVersion !== expected.planVersion
        ) {
          return yield* deskFailure(
            "stale",
            `Task ${body.taskId} approval parameters no longer match the policy; re-read the snapshot.`,
          );
        }
        const now = yield* Clock.currentTimeMillis;
        if (body.expiresAt <= now || body.expiresAt > expected.expiresAt) {
          return yield* deskFailure(
            "stale",
            `Task ${body.taskId} approval window expired or exceeds the server window; re-read the snapshot.`,
          );
        }
        yield* policy.approve({
          actor: userActor(context),
          workspace,
          room: scope.room,
          taskId: body.taskId,
          attempt: body.attempt,
          actionDigest: body.actionDigest,
          planVersion: body.planVersion,
          expiresAt: body.expiresAt,
        });
        // The bound approval now lets the queued task claim on its next evaluation.
        yield* revalidateQueue(scope, environmentId, ProjectId.make(input.projectId));
        return yield* receipt();
      }
      case "policy": {
        const body = yield* decodeDeskActionBody("policy", input.body).pipe(
          Effect.mapError(toDeskError),
        );
        yield* policy.setPolicy({
          actor: userActor(context),
          workspace,
          mode: body.mode,
          ...(body.level === undefined ? {} : { level: body.level }),
          ...(body.restrictions === undefined ? {} : { restrictions: body.restrictions }),
          ...(body.deadline === undefined ? {} : { deadline: body.deadline }),
          ...(body.completionCondition === undefined
            ? {}
            : { completionCondition: body.completionCondition }),
        });
        // The versioned policy now re-adjudicates the queue; a drain re-runs the checks.
        yield* revalidateQueue(scope, environmentId, ProjectId.make(input.projectId));
        return yield* receipt();
      }
      case "stop": {
        const body = yield* decodeDeskActionBody("stop", input.body).pipe(
          Effect.mapError(toDeskError),
        );
        const projectId = ProjectId.make(input.projectId);
        if (body.taskId === undefined) {
          // Whole-room pause: closes new claims and interrupts active runs.
          const result = yield* recovery.pause({ scope, environmentId, projectId });
          // A run the provider could not stop means the pause is not true yet for that task.
          const stillRunning = result.tasks.find((outcome) => outcome.kind === "still-running");
          if (stillRunning !== undefined) {
            return yield* deskFailure(
              "conflict",
              `Task ${stillRunning.id} is still running: the provider has no stop capability or refused the interrupt; the room pause is incomplete.`,
            );
          }
        } else {
          if (body.attempt !== undefined) {
            const task = yield* store.readTask(scope, body.taskId);
            if (task.attempt !== body.attempt) {
              return yield* deskFailure(
                "conflict",
                `Task ${body.taskId} is at attempt ${task.attempt}, not ${body.attempt}.`,
              );
            }
          }
          const outcome = yield* recovery.cancel({
            scope,
            environmentId,
            projectId,
            taskId: body.taskId,
          });
          if (outcome.kind === "not-running") {
            return yield* deskFailure(
              "stale",
              `Task ${body.taskId} is no longer running; re-read the snapshot before stopping.`,
            );
          }
          if (outcome.kind === "still-running") {
            return yield* deskFailure(
              "conflict",
              `Task ${body.taskId} is still running: the provider has no stop capability or refused the interrupt.`,
            );
          }
          // "stopping" commits the stop; "terminal" marks the already-ended run failed.
          // Both are true outcomes, never a false success.
          yield* revalidateQueue(scope, environmentId, projectId);
        }
        return yield* receipt();
      }
      case "resume": {
        yield* decodeDeskActionBody("resume", input.body).pipe(Effect.mapError(toDeskError));
        const result = yield* recovery.resume({
          scope,
          environmentId,
          projectId: ProjectId.make(input.projectId),
        });
        if (!result.reopened) {
          return yield* deskFailure(
            "policy",
            `Resume denied for task(s) ${result.denied.join(", ")}; the room stays paused.`,
          );
        }
        // Reopening the room must re-adjudicate and drain the tasks queued while paused.
        yield* revalidateQueue(scope, environmentId, ProjectId.make(input.projectId));
        return yield* receipt();
      }
      case "review": {
        yield* requireTeam(workspace);
        const body = yield* decodeDeskActionBody("review", input.body).pipe(
          Effect.mapError(toDeskError),
        );
        // Reviewer rule: `task.reviewer` is advisory; the only authorized reviewer is the
        // authenticated local user. Members/agents have no desk review entry, the body
        // carries no identity, and smuggled actor fields were dropped by decoding.
        const task = yield* store.readTask(scope, body.taskId);
        if (task.attempt !== body.attempt) {
          return yield* deskFailure(
            "stale",
            `Task ${body.taskId} is at attempt ${task.attempt}, not ${body.attempt}; re-read before reviewing.`,
          );
        }
        // The task revision is resolved server-side for the same reason as assign.
        const result = yield* scheduler.review({
          scope,
          taskId: body.taskId,
          attempt: task.attempt,
          revision: task.revision,
          accepted: body.accepted,
          opinion: body.opinion,
        });
        // A store-level no-op (a concurrent transition or a duplicate review) must not
        // confirm success: surface a clean stale result instead of a receipt.
        if (!result.changed) {
          return yield* deskFailure(
            "stale",
            `Task ${body.taskId} was already reviewed or moved; re-read before reviewing again.`,
          );
        }
        // Accepting/rejecting can unblock dependants or requeue the rejected task.
        yield* revalidateQueue(scope, environmentId, ProjectId.make(input.projectId));
        return yield* receipt();
      }
    }
  });

  const revalidateQueue = Effect.fn("TeamService.revalidateQueue")(function* (
    scope: TeamStore.TeamScope,
    environmentId: EnvironmentId,
    projectId: ProjectId,
  ) {
    const record = yield* store.setup(scope.workspace);
    if (record === undefined || record.mode !== "team") return;
    const roster = decodeStoredRoster(record.roster);
    if (roster === null) return;
    const modelSelection = yield* defaultModelSelection();
    if (modelSelection === null) return;
    yield* scheduler
      .drain({
        scope,
        text: "",
        members: memberRefs(roster),
        leader: roster.leader,
        environmentId,
        projectId,
        modelSelection,
        branch: null,
        worktreePath: null,
        createdBy: "user",
        creationSource: "web",
      })
      .pipe(
        Effect.catch(() =>
          Effect.logWarning("Team policy re-evaluation could not drain the queue."),
        ),
      );
  });

  // A send receipt only means the turn was accepted. Reconcile persisted terminal
  // runs as well as live ones so a restart never requires resending the prompt.
  const collectReplies = Effect.fn("TeamService.collectReplies")(function* (
    scope: TeamStore.TeamScope,
    environmentId: EnvironmentId,
    projectId: ProjectId,
  ) {
    const { workspace, room } = scope;
    const rows = yield* sql<{
      msg: string;
      member: string;
      attempt: number;
      run: string;
      status: string;
      answer: string | null;
    }>`
      SELECT d.msg,d.member,d.attempt,d.run,r.status,
        (SELECT json_extract(m.payload_json,'$.text') FROM orchestration_v2_projection_messages m
         WHERE m.run_id=d.run AND m.thread_id=b.thread AND m.role='assistant' AND m.streaming=0
         ORDER BY m.created_at DESC,m.rowid DESC LIMIT 1) AS answer
      FROM yc_delivery d JOIN yc_binding b ON b.workspace=d.workspace AND b.room=d.room AND b.member=d.member
      JOIN orchestration_v2_projection_runs r ON r.run_id=d.run AND r.thread_id=b.thread
      WHERE d.workspace=${workspace} AND d.room=${room} AND d.state='sent'
        AND r.status IN ('completed','interrupted','failed','cancelled')
        AND NOT EXISTS(SELECT 1 FROM yc_event e WHERE e.workspace=d.workspace AND e.room=d.room AND e.id='reply:'||d.run)`;
    for (const row of rows) {
      const taskId = row.msg.startsWith("task:") ? row.msg.slice(5) : null;
      const text = row.status === "completed" ? row.answer?.trim() : undefined;
      yield* sql.withTransaction(
        Effect.gen(function* () {
          const inserted = yield* sql<{ seq: number }>`INSERT INTO yc_event(workspace,room,id,body)
          VALUES(${workspace},${room},${"reply:" + row.run},${encodeJsonString({
            type: "reply",
            member: row.member,
            run: row.run,
            taskId,
            text:
              text ||
              (row.status === "completed"
                ? "运行结束，未收到文字回复。"
                : row.status === "failed"
                  ? "运行失败。"
                  : "运行已中断。"),
          })}) ON CONFLICT(workspace,room,id) DO NOTHING RETURNING seq`;
          if (!inserted.length || taskId === null) return;
          const task = (yield* store.readTasks(scope)).find((t) => t.id === taskId);
          if (!task || task.attempt !== row.attempt || task.member !== row.member) return;
          const input = { scope, taskId, attempt: task.attempt, revision: task.revision };
          if (task.state === "running" && text) {
            const finished = yield* scheduler.complete({ ...input, artifact: row.run });
            // A normal chat reply has no review contract. Use the regular acceptance
            // path so leases and dependent jobs obey the same rules as manual review.
            if (
              finished.state === "review" &&
              finished.attempt === row.attempt &&
              finished.reviewer === null &&
              finished.files.length === 0
            ) {
              yield* scheduler.review({
                ...input,
                revision: finished.revision,
                accepted: true,
                opinion: "reply delivered",
              });
            }
          } else if (task.state === "running" || task.state === "stopping") {
            yield* scheduler.fail({
              ...input,
              error:
                task.state === "stopping"
                  ? "stopped"
                  : row.status === "completed"
                    ? "empty_reply"
                    : row.status,
            });
          }
        }),
      );
    }
    if (rows.length) yield* revalidateQueue(scope, environmentId, projectId);
  });

  const command = Effect.fn("TeamService.command")(function* (
    input: DeskCommand,
    context: DeskSessionContext,
  ) {
    return yield* Effect.gen(function* () {
      const environmentId = yield* identity.getEnvironmentId;
      const projectId = ProjectId.make(input.projectId);
      const workspace = workspaceKey(environmentId, projectId);
      yield* verifyProject(projectId);
      const requested = workspaceFieldInBody(input.body) ?? workspace;
      if (!acceptScope(context.local, context.allowed, workspace, requested)) {
        return yield* deskFailure(
          "scope",
          "The desk connection is not the identified local desktop with the required scope for this workspace.",
        );
      }
      const scope: TeamStore.TeamScope = { workspace, room: input.room };

      // The decoded body is the idempotency identity: a retry whose body reorders keys or
      // smuggles extra fields decodes to the same value and replays instead of conflicting.
      const decoded = yield* decodeDeskActionBody(input.action, input.body).pipe(
        Effect.mapError(toDeskError),
      );
      const canonical = stableStringify({
        action: input.action,
        body: decoded,
      });
      const receiptId = `${RECEIPT_PREFIX}${input.requestId}`;
      // Atomically claim the receipt: only the inserting executor proceeds, so concurrent
      // duplicates never execute side effects twice. A loser sees the winner's row and
      // gets a consistent replay (done), in-progress (pending), or conflict response.
      const claimed = yield* sql<{ readonly id: string }>`
        INSERT INTO yc_event (workspace, room, id, body)
        VALUES (${workspace}, ${input.room}, ${receiptId},
          ${encodeJsonString({ type: "receipt", canonical })})
        ON CONFLICT(workspace, room, id) DO NOTHING
        RETURNING id`;
      if (claimed.length === 0) {
        const existing = yield* sql<{ readonly body: string }>`
          SELECT body FROM yc_event
          WHERE workspace = ${workspace} AND room = ${input.room} AND id = ${receiptId}`;
        if (existing.length === 0) {
          // The winner's failed attempt deleted the receipt between our insert and select:
          // surface a clean retryable response instead of a defect.
          return yield* deskFailure(
            "pending",
            `Team command ${input.requestId} is still being applied; retry shortly.`,
          );
        }
        const stored = parseReceipt(existing[0]!.body);
        if (stored === null || stored.canonical !== canonical) {
          return yield* deskFailure(
            "conflict",
            `Team command ${input.requestId} was already recorded with a different body.`,
          );
        }
        if (stored.receipt !== null) return stored.receipt;
        // An in-flight (or crash-stranded) receipt: never re-run side effects. Recovery is
        // to re-issue the same action with a fresh requestId; every action is idempotent or
        // absolute-state, and choose probes the already-saved roster.
        return yield* deskFailure(
          "pending",
          `Team command ${input.requestId} is still being applied; retry shortly.`,
        );
      }

      // An authenticated user turn boundary restarts the room's auto-relay chain.
      yield* relay.reset(scope);

      const floor =
        (yield* sql<{ readonly max: number | null }>`
            SELECT MAX(seq) AS max FROM yc_event
            WHERE workspace = ${workspace} AND room = ${input.room}`)[0]?.max ?? 0;

      const outcome = yield* dispatch(input, context, scope, environmentId).pipe(
        Effect.map((receipt) => ({ kind: "ok" as const, receipt })),
        Effect.catch((error) => Effect.succeed({ kind: "error" as const, error })),
      );
      if (outcome.kind === "error") {
        // Deterministic failures leave no partial side effects (each store call is its own
        // transaction and choose's two-step write is probe-safe), so the receipt is removed
        // and a retry may re-execute. A crash before this point leaves a pending receipt,
        // which retries surface as "pending" instead of re-running side effects.
        yield* sql`
          DELETE FROM yc_event
          WHERE workspace = ${workspace} AND room = ${input.room} AND id = ${receiptId}`.pipe(
          Effect.catch(() => Effect.void),
        );
        return yield* Effect.fail(toDeskError(outcome.error));
      }

      yield* sql`
        UPDATE yc_event SET body = ${encodeJsonString({
          type: "receipt",
          canonical,
          receipt: outcome.receipt,
        })}
        WHERE workspace = ${workspace} AND room = ${input.room} AND id = ${receiptId}`;
      yield* publishNew(scope, input.projectId, floor);
      return outcome.receipt;
    }).pipe(Effect.mapError(toDeskError));
  });

  const subscribe = (
    cursor: DeskCursor,
    context: DeskSessionContext,
  ): Stream.Stream<DeskEvent, DeskError> =>
    Stream.unwrap(
      Effect.gen(function* () {
        const environmentId = yield* identity.getEnvironmentId;
        const projectId = ProjectId.make(cursor.projectId);
        const workspace = workspaceKey(environmentId, projectId);
        yield* verifyProject(projectId);
        if (!acceptScope(context.local, context.allowed, workspace, workspace)) {
          return yield* deskFailure(
            "scope",
            "The desk connection is not the identified local desktop with read access to this workspace.",
          );
        }
        // Register the live buffer before reading history, then merge: the seq floor
        // deduplicates history against live, so no event is duplicated or missing.
        const subscription = yield* PubSub.subscribe(events);
        const highWaterRow = yield* sql<{ readonly max: number | null }>`
          SELECT MAX(seq) AS max FROM yc_event
          WHERE workspace = ${workspace} AND room = ${cursor.room}`;
        const highWater = highWaterRow[0]?.max ?? 0;
        const after = Math.max(0, Math.trunc(cursor.after));
        // Join the scope's tail publisher: rows committed after this high water reach the
        // bus from any writer (commands, relay, policy, direct writes). Rows at or below it
        // are replayed below or dropped by the live seq filter, so nothing doubles or gaps.
        const registration = yield* registrationFor(
          workspace,
          cursor.room,
          cursor.projectId,
          highWater,
        );
        yield* Effect.forkScoped(
          collectReplies({ workspace, room: cursor.room }, environmentId, projectId).pipe(
            Effect.catch((error) => logScanError(error)),
            Effect.repeat(Schedule.spaced("1 second")),
          ),
        );
        // A per-subscription tail scanner lives and dies with this stream's scope, so a
        // non-command writer's rows reach the live subscriber (deterministic: tests advance
        // the TestClock instead of sleeping).
        yield* Effect.forkScoped(
          registration.lock.withPermit(scanRegistration(registration)).pipe(
            Effect.catch((error) => logScanError(error)),
            Effect.repeat(Schedule.spaced(SCAN_INTERVAL)),
          ),
        );
        const history = yield* sql<{
          readonly seq: number;
          readonly id: string;
          readonly body: string;
        }>`SELECT seq, id, body FROM yc_event
           WHERE workspace = ${workspace} AND room = ${cursor.room}
             AND seq > ${after} AND seq <= ${highWater}
             AND id NOT LIKE ${`${RECEIPT_PREFIX}%`}
           ORDER BY seq`;
        const floor = Math.max(highWater, after);
        const live = Stream.fromSubscription(subscription).pipe(
          Stream.filter(
            (event) =>
              event.projectId === cursor.projectId &&
              event.room === cursor.room &&
              event.seq > floor,
          ),
        );
        return Stream.concat(
          Stream.fromIterable(history.map((row) => eventOf(cursor.projectId, cursor.room, row))),
          live,
        );
      }).pipe(Effect.mapError(toDeskError)),
    );

  const setup = Effect.fn("TeamService.setup")(function* (
    input: DeskSetupQuery,
    context: DeskSessionContext,
  ) {
    return yield* Effect.gen(function* () {
      const environmentId = yield* identity.getEnvironmentId;
      const projectId = ProjectId.make(input.projectId);
      const workspace = workspaceKey(environmentId, projectId);
      yield* verifyProject(projectId);
      if (!acceptScope(context.local, context.allowed, workspace, workspace)) {
        return yield* deskFailure(
          "scope",
          "The desk connection is not the identified local desktop with read access to this workspace.",
        );
      }
      const record = yield* store.setup(workspace);
      if (record === undefined) {
        return {
          projectId: input.projectId,
          room: input.room,
          revision: 0,
          mode: "new" as const,
          roster: null,
          pending: null,
          readyToDeliver: null,
          paused: false,
          policy: policySnapshotOf(null),
          tasks: [],
        } satisfies DeskSetupSnapshot;
      }
      const scope: TeamStore.TeamScope = { workspace, room: input.room };
      const tasks = yield* store.readTasks(scope);
      const roster = decodeStoredRoster(record.roster);
      const paused = yield* store.isPaused(scope);
      // Only an unconfigured workspace holds genuinely parked requests: posts recorded in
      // team/solo mode were delivered through their own path and are never re-decisioned.
      const pending = record.mode === "new" ? yield* pendingSnapshot(workspace) : null;
      const readyToDeliver =
        record.mode === "team" ? yield* teamReadySnapshot(workspace, input.room) : null;
      return {
        projectId: input.projectId,
        room: input.room,
        revision: record.revision,
        mode: record.mode,
        roster,
        pending,
        readyToDeliver,
        paused,
        policy: policySnapshotOf(record.policy),
        tasks: yield* taskSnapshots(scope, tasks, roster),
      } satisfies DeskSetupSnapshot;
    }).pipe(Effect.mapError(toDeskError));
  });

  const discuss = Effect.fn("TeamService.discuss")(function* (
    input: DeskDiscussInput,
    context: DeskSessionContext,
  ) {
    return yield* Effect.gen(function* () {
      const environmentId = yield* identity.getEnvironmentId;
      const projectId = ProjectId.make(input.projectId);
      const workspace = workspaceKey(environmentId, projectId);
      yield* verifyProject(projectId);
      if (!acceptScope(context.local, context.allowed, workspace, workspace)) {
        return yield* deskFailure(
          "scope",
          "The desk connection is not the identified local desktop with operate access for this workspace.",
        );
      }
      if (input.room.trim() === "") {
        return yield* deskFailure("body", "A room is required for advisor discussion.");
      }
      if (input.requestId.trim() === "") {
        return yield* deskFailure("body", "A request id is required for advisor discussion.");
      }
      return yield* advisor.discuss({
        environmentId,
        workspace,
        projectId,
        room: input.room,
        requestId: input.requestId,
        advisor: input.advisor,
        goal: input.goal,
        message: input.message,
        history: input.history,
        draft: input.draft,
      });
    }).pipe(Effect.mapError(toDeskError));
  });

  return TeamService.of({ command, subscribe, setup, discuss });
});

export const layer = Layer.effect(TeamService, make);

/** WS handlers: fail closed with a DeskError when the team services are not provided. */
export const deskCommand = (input: DeskCommand, context: DeskSessionContext) =>
  Effect.flatMap(Effect.serviceOption(TeamService), (option) =>
    Option.match(option, {
      onNone: () => deskFailure("unavailable", "Team services are not available on this server."),
      onSome: (service) => service.command(input, context),
    }),
  );

export const deskSubscribe = (input: DeskCursor, context: DeskSessionContext) =>
  Stream.unwrap(
    Effect.flatMap(Effect.serviceOption(TeamService), (option) =>
      Option.match(option, {
        onNone: () => deskFailure("unavailable", "Team services are not available on this server."),
        onSome: (service) => Effect.succeed(service.subscribe(input, context)),
      }),
    ),
  );

export const deskSetup = (input: DeskSetupQuery, context: DeskSessionContext) =>
  Effect.flatMap(Effect.serviceOption(TeamService), (option) =>
    Option.match(option, {
      onNone: () => deskFailure("unavailable", "Team services are not available on this server."),
      onSome: (service) => service.setup(input, context),
    }),
  );

export const deskDiscuss = (input: DeskDiscussInput, context: DeskSessionContext) =>
  Effect.flatMap(Effect.serviceOption(TeamService), (option) =>
    Option.match(option, {
      onNone: () => deskFailure("unavailable", "Team services are not available on this server."),
      onSome: (service) => service.discuss(input, context),
    }),
  );
