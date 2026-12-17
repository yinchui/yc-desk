import {
  acceptScope,
  decodeDeskActionBody,
  DeskRoster,
  ProjectId,
  validRoster,
  type DeskCommand,
  type DeskCursor,
  type DeskError,
  type DeskEvent,
  type DeskReceipt,
  type EnvironmentId,
  type ModelSelection,
  type Roster,
} from "@t3tools/contracts";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Predicate from "effect/Predicate";
import * as PubSub from "effect/PubSub";
import * as Ref from "effect/Ref";
import * as Schema from "effect/Schema";
import * as Semaphore from "effect/Semaphore";
import * as SqlClient from "effect/sql/SqlClient";
import * as Stream from "effect/Stream";

import { ServerEnvironmentIdentity } from "../environment/ServerEnvironment.ts";
import { ProjectStoreV2 } from "../orchestration-v2/ProjectStore.ts";
import { ProviderRegistry } from "../provider/ProviderRegistry.ts";
import { workspaceKey } from "./Delivery.ts";
import { sortClaims } from "./FileClaims.ts";
import { listLocalCandidates } from "./LocalProvider.ts";
import * as PolicyStore from "./PolicyStore.ts";
import { validateGraph } from "./ReadyTasks.ts";
import * as Recovery from "./Recovery.ts";
import { expandAll, route } from "./Route.ts";
import * as RouterSession from "./RouterSession.ts";
import * as Scheduler from "./Scheduler.ts";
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
  }
>()("t3/team/TeamService") {}

/** A scope-bound facade: `desk.command(input)` / `desk.subscribe(input)` for one session. */
export const bindSession = (
  service: TeamService["Service"],
  context: DeskSessionContext,
): {
  readonly command: (input: DeskCommand) => Effect.Effect<DeskReceipt, DeskError>;
  readonly subscribe: (input: DeskCursor) => Stream.Stream<DeskEvent, DeskError>;
} => ({
  command: (input) => service.command(input, context),
  subscribe: (input) => service.subscribe(input, context),
});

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

const make = Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;
  const store = yield* TeamStore.TeamStore;
  const bridge = yield* ThreadBridge.ThreadBridge;
  const scheduler = yield* Scheduler.Scheduler;
  const recovery = yield* Recovery.Recovery;
  const policy = yield* PolicyStore.PolicyStore;
  const router = yield* RouterSession.RouterSession;
  const relay = yield* TeamRelay.TeamRelay;
  const providers = yield* ProviderRegistry;
  const projects = yield* ProjectStoreV2;
  const identity = yield* ServerEnvironmentIdentity;

  // One live bus per TeamService instance; publication serializes so the seq
  // watermark never skips a committed row (single-writer SQLite commits in seq order).
  const events = yield* PubSub.unbounded<DeskEvent>();
  const publishMutex = yield* Semaphore.make(1);
  const watermarkRefs = new Map<string, Ref.Ref<number>>();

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

  const watermarkFor = (key: string) =>
    Effect.suspend(() => {
      const existing = watermarkRefs.get(key);
      return existing !== undefined
        ? Effect.succeed(existing)
        : Ref.make(0).pipe(Effect.tap((ref) => Effect.sync(() => watermarkRefs.set(key, ref))));
    });

  /** Publishes every row committed since the last scan; receipt rows are skipped. */
  const publishNew = (scope: TeamStore.TeamScope, projectId: ProjectId) =>
    publishMutex.withPermit(
      Effect.gen(function* () {
        const ref = yield* watermarkFor(`${scope.workspace}\u0000${scope.room}`);
        const watermark = yield* Ref.get(ref);
        const rows = yield* sql<{
          readonly seq: number;
          readonly id: string;
          readonly body: string;
        }>`SELECT seq, id, body FROM yc_event
           WHERE workspace = ${scope.workspace} AND room = ${scope.room} AND seq > ${watermark}
           ORDER BY seq`;
        for (const row of rows) {
          if (row.id.startsWith(RECEIPT_PREFIX)) continue;
          yield* PubSub.publish(events, eventOf(projectId, scope.room, row));
        }
        const last = rows[rows.length - 1]?.seq;
        if (last !== undefined && last > watermark) yield* Ref.set(ref, last);
      }),
    );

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
          yield* store.saveRoster(workspace, input.revision, encodeJsonString(body.roster));
          yield* store.decide(workspace, input.revision + 1, "confirm");
        } else {
          yield* store.decide(workspace, input.revision, body.choice);
        }
        return yield* receipt();
      }
      case "post": {
        const body = yield* decodeDeskActionBody("post", input.body).pipe(
          Effect.mapError(toDeskError),
        );
        // The request is recorded first; delivery failures never undo it and the original
        // delivery rows recover later (Recovery.recover).
        const state = yield* store.post(scope, input.requestId, encodeJsonString(body));
        if (state === "replayed") return yield* receipt();
        const record = yield* store.setup(workspace);
        if (record === undefined || record.mode !== "team") {
          // `new` only parks the request; `solo` keeps the existing single-person path.
          return yield* receipt();
        }
        const roster = decodeStoredRoster(record.roster);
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
        // Null means "wait for the user to name recipients"; never a broadcast.
        if (resolved === null) return yield* receipt();
        const modelSelection = body.modelSelection ?? (yield* defaultModelSelection());
        if (modelSelection === null) return yield* receipt();
        const projectId = ProjectId.make(input.projectId);
        const delivery = Effect.gen(function* () {
          if (Scheduler.isSimple(body.text)) {
            yield* Effect.forEach(
              resolved,
              (member) =>
                bridge.deliver({
                  environmentId,
                  workspace,
                  room: scope.room,
                  message: `post:${input.requestId}`,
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
            );
          } else {
            yield* scheduler.dispatch({
              scope,
              text: body.text,
              members: memberRefs(roster),
              leader: roster.leader,
              environmentId,
              projectId,
              modelSelection,
              branch: null,
              worktreePath: null,
              createdBy: "user",
              creationSource: "web",
            });
          }
        });
        yield* delivery.pipe(
          Effect.catch(() =>
            Effect.logWarning("Team post recorded but delivery failed; recovery will reconcile."),
          ),
        );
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
        yield* recovery.reassign({
          scope,
          environmentId,
          projectId,
          taskId: body.taskId,
          revision: input.revision,
          member: body.memberId,
        });
        return yield* receipt();
      }
      case "approve": {
        yield* requireTeam(workspace);
        const body = yield* decodeDeskActionBody("approve", input.body).pipe(
          Effect.mapError(toDeskError),
        );
        // Only the authenticated user actor can approve; the body never carries an actor.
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
          yield* recovery.pause({ scope, environmentId, projectId });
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
          yield* recovery.cancel({
            scope,
            environmentId,
            projectId,
            taskId: body.taskId,
          });
        }
        return yield* receipt();
      }
      case "resume": {
        yield* decodeDeskActionBody("resume", input.body).pipe(Effect.mapError(toDeskError));
        yield* recovery.resume({
          scope,
          environmentId,
          projectId: ProjectId.make(input.projectId),
        });
        return yield* receipt();
      }
      case "review": {
        yield* requireTeam(workspace);
        const body = yield* decodeDeskActionBody("review", input.body).pipe(
          Effect.mapError(toDeskError),
        );
        // Reviewer authorization: the caller is the authenticated local user of this
        // environment (every desk command is); the body carries no identity and any
        // smuggled actor field was dropped by decoding, so no shadow identity is accepted.
        yield* scheduler.review({
          scope,
          taskId: body.taskId,
          attempt: body.attempt,
          revision: input.revision,
          accepted: body.accepted,
          opinion: body.opinion,
        });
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

      // Idempotency by requestId: the same body replays the original receipt; a different
      // body conflicts; an unfinished earlier attempt re-executes.
      const canonical = encodeJsonString({
        action: input.action,
        body: input.body,
        revision: input.revision,
      });
      const receiptId = `${RECEIPT_PREFIX}${input.requestId}`;
      const existing = yield* sql<{ readonly body: string }>`
        SELECT body FROM yc_event
        WHERE workspace = ${workspace} AND room = ${input.room} AND id = ${receiptId}`;
      if (existing.length > 0) {
        const stored = parseReceipt(existing[0]!.body);
        if (stored === null || stored.canonical !== canonical) {
          return yield* deskFailure(
            "conflict",
            `Team command ${input.requestId} was already recorded with a different body.`,
          );
        }
        if (stored.receipt !== null) return stored.receipt;
      } else {
        yield* sql`
          INSERT INTO yc_event (workspace, room, id, body)
          VALUES (${workspace}, ${input.room}, ${receiptId},
            ${encodeJsonString({ type: "receipt", canonical })})
          ON CONFLICT(workspace, room, id) DO NOTHING`;
      }

      // An authenticated user turn boundary restarts the room's auto-relay chain.
      yield* relay.reset(scope);

      const receipt = yield* dispatch(input, context, scope, environmentId);
      yield* sql`
        UPDATE yc_event SET body = ${encodeJsonString({ type: "receipt", canonical, receipt })}
        WHERE workspace = ${workspace} AND room = ${input.room} AND id = ${receiptId}`;
      yield* publishNew(scope, projectId);
      return receipt;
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

  return TeamService.of({ command, subscribe });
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
