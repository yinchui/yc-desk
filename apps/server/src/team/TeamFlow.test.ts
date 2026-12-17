// ── C16: 双成员并行、停机与恢复验收 ─────────────────────────────
// Real team stack (TeamService/Scheduler/Recovery/TeamStore/ThreadBridge/Policy/
// FileLeaseStore) over in-memory SQLite plus one controllable thread adapter.

import { assert, it } from "@effect/vitest";
import {
  EnvironmentId,
  ProjectId,
  ProviderDriverKind,
  ProviderInstanceId,
  RunId,
  type DeskCommand,
  type ModelSelection,
  type OrchestrationV2Actor,
  type OrchestrationV2CreationSource,
  type ServerProvider,
} from "@t3tools/contracts";
import * as NodeSqliteClient from "@t3tools/shared/nodeSqliteClient";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Result from "effect/Result";
import * as Schema from "effect/Schema";
import * as SqlClient from "effect/sql/SqlClient";
import * as Stream from "effect/Stream";
import { expect, test } from "vite-plus/test";

import { ServerEnvironmentIdentity } from "../environment/ServerEnvironment.ts";
import { ProjectStoreV2, type ProjectRow } from "../orchestration-v2/ProjectStore.ts";
import { runMigrations } from "../persistence/Migrations.ts";
import {
  ThreadManagementService,
  type ThreadManagementInterruptInput,
  type ThreadManagementInterruptResult,
  type ThreadManagementSendResult,
} from "../orchestration-v2/ThreadManagementService.ts";
import { ProviderRegistry } from "../provider/ProviderRegistry.ts";
import * as AdvisorSession from "./AdvisorSession.ts";
import {
  advisorThreadId,
  createThreadCommandId,
  memberThreadId,
  sendCommandId,
  workspaceKey,
} from "./Delivery.ts";
import * as FileLeaseStore from "./FileLeaseStore.ts";
import * as PolicyStore from "./PolicyStore.ts";
import * as Recovery from "./Recovery.ts";
import * as RouterSession from "./RouterSession.ts";
import * as Scheduler from "./Scheduler.ts";
import * as TeamRelay from "./TeamRelay.ts";
import * as TeamService from "./TeamService.ts";
import * as TeamStore from "./TeamStore.ts";
import * as ThreadBridge from "./ThreadBridge.ts";

/** Half-open run span: [start, end) in one monotonic event counter (never wall-clock). */
type Span = { start: number; end: number };

/** True when two half-open spans intersect; touching at one point does not overlap. */
function overlap(a: Span, b: Span) {
  return Math.max(a.start, b.start) < Math.min(a.end, b.end);
}

test("C16 双成员并行、停机与恢复验收", () => {
  // Brief step 1: an interval containing another overlaps; touching endpoints do not.
  expect(overlap({ start: 1, end: 4 }, { start: 2, end: 3 })).toBe(true);
  expect(overlap({ start: 1, end: 2 }, { start: 2, end: 3 })).toBe(false);
  // More half-open edge cases: exact equality, partial overlap in both directions,
  // disjoint spans and the degenerate zero-length span.
  expect(overlap({ start: 2, end: 5 }, { start: 2, end: 5 })).toBe(true);
  expect(overlap({ start: 2, end: 3 }, { start: 1, end: 4 })).toBe(true);
  expect(overlap({ start: 3, end: 6 }, { start: 1, end: 4 })).toBe(true);
  expect(overlap({ start: 1, end: 2 }, { start: 3, end: 4 })).toBe(false);
  expect(overlap({ start: 3, end: 4 }, { start: 1, end: 2 })).toBe(false);
  expect(overlap({ start: 5, end: 5 }, { start: 5, end: 5 })).toBe(false);
  expect(overlap({ start: 1, end: 2 }, { start: 1, end: 2 })).toBe(true);
});

/**
 * The C16 concurrency probe: `start(id)` fires when the adapter begins handling a request.
 * `entered` waits for BOTH members; spans record only after `release()`, so a serial
 * implementation fails by timeout. The counter is monotonic — never wall-clock.
 */
function makeProbe() {
  const both = Promise.withResolvers<void>();
  const release = Promise.withResolvers<void>();
  const starts = new Map<string, number>();
  const spans = new Map<string, Span>();
  let seq = 0;
  return {
    entered: both.promise,
    release: () => release.resolve(),
    spans,
    started: () => new Set(starts.keys()),
    async start(id: string) {
      if (starts.has(id)) throw Error("duplicate run");
      const start = ++seq;
      starts.set(id, start);
      if (starts.size === 2) both.resolve();
      await release.promise;
      spans.set(id, { start, end: ++seq });
    },
  };
}

test("C16 探针闸门：双成员都进入才放行，重复运行报错，区间单调且相交", async () => {
  const probe = makeProbe();
  let enteredResolved = false;
  void probe.entered.then(() => {
    enteredResolved = true;
  });
  // One member alone never releases the gate.
  const runA = probe.start("a");
  expect(enteredResolved).toBe(false);
  expect(probe.spans.size).toBe(0);
  const runB = probe.start("b");
  await probe.entered;
  expect(enteredResolved).toBe(true);
  // Both members are in-flight: nothing may end before the release.
  expect(probe.spans.size).toBe(0);
  probe.release();
  await Promise.all([runA, runB]);
  expect(probe.spans.size).toBe(2);
  expect(overlap(probe.spans.get("a")!, probe.spans.get("b")!)).toBe(true);
  // The recorded endpoints are one shared monotonic counter (no wall-clock involved).
  const ends = [probe.spans.get("a")!.end, probe.spans.get("b")!.end];
  const starts = [probe.spans.get("a")!.start, probe.spans.get("b")!.start];
  expect(Math.max(...starts)).toBeLessThan(Math.min(...ends));
  // A duplicate run is a real defect signal, never silently merged.
  await expect(probe.start("a")).rejects.toThrow("duplicate run");
});

// ── Harness: real team layers + one controllable thread adapter ──────────────────

const TEST_ENV = EnvironmentId.make("env:test");
const TEST_PROJECT = ProjectId.make("project:test");
const TEST_WORKSPACE = workspaceKey(TEST_ENV, TEST_PROJECT);
/** Both members live on the SAME provider instance; per-instance slots allow 2. */
const TEST_INSTANCE = "inst-a";
const TEST_MODEL: ModelSelection = {
  instanceId: ProviderInstanceId.make(TEST_INSTANCE),
  model: "test-model",
};
const ROOM = "r";
const SCOPE: TeamStore.TeamScope = { workspace: TEST_WORKSPACE, room: ROOM };
const createdBy: OrchestrationV2Actor = "user";
const creationSource: OrchestrationV2CreationSource = "web";

/** The authenticated local desktop session the real TeamService requires. */
const DESK_CTX: TeamService.DeskSessionContext = {
  sessionId: "session:test-user",
  local: true,
  allowed: true,
};

const memberRefs = (ids: readonly string[]): readonly Scheduler.MemberRef[] =>
  ids.map((id) => ({ id, instance: TEST_INSTANCE, level: 1 }));

const rosterJson = (memberIds: readonly string[], leader: string | null = null): string =>
  JSON.stringify({
    members: memberIds.map((id) => ({
      id,
      name: id,
      role: "member",
      prompt: "You are a team member.",
      instance: TEST_INSTANCE,
      model: "test-model",
      tools: [] as readonly string[],
      level: 1,
    })),
    leader,
  });

/** Seeds a confirmed team workspace row, as the C12 suite does. */
const seedTeamWorkspace = (memberIds: readonly string[], leader: string | null = null) =>
  Effect.gen(function* () {
    const sql = yield* SqlClient.SqlClient;
    yield* sql`
      INSERT INTO yc_workspace (workspace, revision, mode, policy, roster)
      VALUES (${TEST_WORKSPACE}, 0, 'team', '{}', ${rosterJson(memberIds, leader)})`;
  });

const dispatchRequest = (
  memberIds: readonly string[],
  leader: string | null,
): Scheduler.DispatchRequest => ({
  scope: SCOPE,
  text: "",
  members: memberRefs(memberIds),
  leader,
  environmentId: TEST_ENV,
  projectId: TEST_PROJECT,
  modelSelection: TEST_MODEL,
  branch: null,
  worktreePath: null,
  createdBy,
  creationSource,
});

const deskCommandPayload = (overrides: Partial<DeskCommand> = {}): DeskCommand => ({
  projectId: "project:test",
  room: ROOM,
  requestId: "req-1",
  revision: 0,
  action: "post",
  body: {
    text: "Check this?",
    to: ["m1"],
    auto: false,
    modelSelection: { instanceId: TEST_INSTANCE, model: "test-model" },
  },
  ...overrides,
});

const deskProvider = (): ServerProvider => ({
  instanceId: ProviderInstanceId.make(TEST_INSTANCE),
  driver: ProviderDriverKind.make("codex"),
  enabled: true,
  installed: true,
  version: "1.0.0",
  status: "ready",
  auth: { status: "authenticated" },
  checkedAt: "2026-10-25T00:00:00.000Z",
  models: [{ slug: "test-model", name: "Test Model", isCustom: false, capabilities: null }],
  slashCommands: [],
  skills: [],
  usageLimits: {
    checkedAt: "2026-10-25T00:00:00.000Z",
    windows: [{ id: "session", kind: "session", label: "Session", usedPercent: 0 }],
  },
  versionAdvisory: {
    status: "current",
    currentVersion: "1.0.0",
    latestVersion: "1.0.0",
    updateCommand: null,
    canUpdate: false,
    checkedAt: null,
    message: null,
  },
});

/**
 * One ready local simulated provider instance (C16 never spends real quota). Every other
 * registry method is a never-called stub; TeamService only reads getProviders.
 */
const makeFakeProviders = (): ProviderRegistry["Service"] =>
  ({
    getProviders: Effect.succeed([deskProvider()]),
    refresh: () => Effect.succeed([deskProvider()]),
    refreshInstance: () => Effect.succeed([deskProvider()]),
    reloadSecretsAndRefresh: () => Effect.succeed([deskProvider()]),
    rebuildMissingAndRefresh: Effect.succeed([deskProvider()]),
    applySecretAndRefresh: () => Effect.succeed([deskProvider()]),
    prepareUpdate: () => Effect.void,
    refreshAfterUpdate: () => Effect.succeed([deskProvider()]),
    refreshWorkspaceSnapshot: () => Effect.succeed([deskProvider()]),
    runtimeModeLimits: () => Effect.succeed([]),
    invalidateModelCaches: () => Effect.void,
    refreshModelCatalog: Effect.void,
    refreshUsageLimits: () => Effect.void,
    getProviderMaintenanceCapabilitiesForInstance: () => Effect.succeed([]),
    setProviderMaintenanceActionState: () => Effect.succeed([deskProvider()]),
    streamChanges: Stream.empty,
  }) as unknown as ProviderRegistry["Service"];

type FakeThread = {
  readonly projectId: string;
  readonly interactionMode: string;
  readonly runtimeMode: string;
  readonly deletedAt: string | null;
};

type FakeRun = { readonly id: string; readonly status: string };

type ThreadCreate = {
  readonly branch: string | null;
  readonly worktreePath: string | null;
  readonly toolOverrides: unknown;
};

type FakeState = {
  readonly receipts: Set<string>;
  readonly threads: Map<string, FakeThread>;
  readonly runByCommand: Map<string, string>;
  readonly runs: Map<string, FakeRun>;
  readonly threadByRun: Map<string, string>;
  readonly threadCreates: ThreadCreate[];
  sendCalls: number;
  startCalls: number;
  createCalls: number;
  sendError: unknown | null;
  sendInputs: Array<Record<string, unknown>>;
  advisorOutput: unknown | null;
  advisorMessage: string | null;
  advisorTimedOut: boolean;
  advisorWaitInputs: Array<Record<string, unknown>>;
  readonly interruptCalls: ThreadManagementInterruptInput[];
  interruptMode: "requested" | "terminal" | "none";
  interruptError: unknown | null;
  /**
   * The simulated provider event: invoked when the adapter actually begins handling a send
   * (not when the RPC was issued). The test maps thread ids to probe ids start("a")/start("b").
   */
  onSend: ((threadId: string) => Promise<void>) | null;
};

const makeFakeState = (): FakeState => ({
  receipts: new Set(),
  threads: new Map(),
  runByCommand: new Map(),
  runs: new Map(),
  threadByRun: new Map(),
  threadCreates: [],
  sendCalls: 0,
  startCalls: 0,
  createCalls: 0,
  sendError: null,
  sendInputs: [],
  advisorOutput: null,
  advisorMessage: null,
  advisorTimedOut: false,
  advisorWaitInputs: [],
  interruptCalls: [],
  interruptMode: "requested",
  interruptError: null,
  onSend: null,
});

class FakeThreadNotFound extends Schema.TaggedError<FakeThreadNotFound>()("FakeThreadNotFound", {
  threadId: Schema.String,
}) {
  override get message(): string {
    return `fake thread ${this.threadId} not found`;
  }
}

const interruptResultOf = (
  state: FakeState,
  input: ThreadManagementInterruptInput,
): ThreadManagementInterruptResult => {
  if (state.interruptMode === "terminal") {
    return {
      type: "already_terminal",
      run: { id: input.runId ?? RunId.make("run:x"), status: "cancelled" },
    } as unknown as ThreadManagementInterruptResult;
  }
  if (state.interruptMode === "none") {
    return { type: "no_active_run" } as unknown as ThreadManagementInterruptResult;
  }
  return {
    type: "interrupt_requested",
    run: { id: input.runId ?? RunId.make("run:x"), status: "running" },
    dispatch: { sequence: 0, storedEvents: [] },
  } as unknown as ThreadManagementInterruptResult;
};

const makeFakeTm = (state: FakeState) => {
  const tm = {
    hasReceipt: (commandId: string) => Effect.succeed(state.receipts.has(commandId)),
    dispatch: (command: {
      readonly type: string;
      readonly commandId: string;
      readonly threadId: string;
      readonly projectId: string;
      readonly interactionMode: string;
      readonly runtimeMode: string;
      readonly branch?: string | null;
      readonly worktreePath?: string | null;
      readonly toolOverrides?: unknown;
    }) => {
      if (command.type === "thread.create" && !state.receipts.has(command.commandId)) {
        state.receipts.add(command.commandId);
        state.createCalls += 1;
        state.threads.set(command.threadId, {
          projectId: command.projectId,
          interactionMode: command.interactionMode,
          runtimeMode: command.runtimeMode,
          deletedAt: null,
        });
        state.threadCreates.push({
          branch: command.branch ?? null,
          worktreePath: command.worktreePath ?? null,
          toolOverrides: command.toolOverrides,
        });
      }
      return Effect.succeed({ sequence: 0, storedEvents: [] });
    },
    sendToThread: (input: {
      readonly commandId: string;
      readonly threadId: string;
      readonly messageId: string;
      readonly [key: string]: unknown;
    }) =>
      Effect.gen(function* () {
        state.sendInputs.push(input);
        state.sendCalls += 1;
        if (state.sendError !== null) return yield* Effect.fail(state.sendError);
        // The adapter begins handling the request here: the provider event feeds the probe.
        if (state.onSend !== null) yield* Effect.promise(() => state.onSend!(input.threadId));
        const existing = state.runByCommand.get(input.commandId);
        if (existing !== undefined) {
          const run = state.runs.get(existing)!;
          return {
            run: { id: RunId.make(run.id), status: run.status },
          } as unknown as ThreadManagementSendResult;
        }
        state.receipts.add(input.commandId);
        state.startCalls += 1;
        const runId = `run:${state.startCalls}`;
        state.runByCommand.set(input.commandId, runId);
        state.runs.set(runId, { id: runId, status: "running" });
        state.threadByRun.set(runId, input.threadId);
        return {
          run: { id: RunId.make(runId), status: "running" },
        } as unknown as ThreadManagementSendResult;
      }),
    waitForThread: (input: {
      readonly projectId: string;
      readonly threadId: string;
      readonly runId?: string;
      readonly timeoutMs: number;
      readonly untilOutput?: boolean;
    }) =>
      Effect.sync(() => {
        state.advisorWaitInputs.push(input);
        const runId = input.runId ?? "run:unknown";
        return {
          threadId: input.threadId,
          timedOut: state.advisorTimedOut,
          run:
            state.advisorOutput === null
              ? { id: RunId.make(runId), status: "completed" }
              : {
                  id: RunId.make(runId),
                  status: "completed",
                  output: { value: state.advisorOutput },
                },
        } as unknown;
      }),
    getThreadRecords: (
      threadId: string,
      fields: ReadonlyArray<string>,
      filter?: {
        readonly runForMessageId?: string;
        readonly turnItemRunIds?: ReadonlyArray<string>;
      },
    ) =>
      Effect.gen(function* () {
        const thread = state.threads.get(threadId);
        if (thread === undefined) return yield* new FakeThreadNotFound({ threadId });
        const runs = fields.includes("runs")
          ? [...state.threadByRun.entries()]
              .filter(([, tid]) => tid === threadId)
              .map(([runId]) => state.runs.get(runId)!)
          : [];
        const turnItems =
          fields.includes("turnItems") && state.advisorMessage !== null
            ? [
                {
                  id: "advisor-item-1",
                  type: "assistant_message",
                  text: state.advisorMessage,
                  runId:
                    filter?.turnItemRunIds?.[0] ??
                    [...state.threadByRun.values()].at(-1) ??
                    "run:advisor",
                },
              ]
            : [];
        return { thread, runs, turnItems } as unknown;
      }),
    interruptThread: (input: ThreadManagementInterruptInput) =>
      Effect.gen(function* () {
        state.interruptCalls.push(input);
        if (state.interruptError !== null) return yield* Effect.fail(state.interruptError);
        return yield* Effect.succeed(interruptResultOf(state, input));
      }),
  };
  return tm as unknown as ThreadManagementService["Service"];
};

const makeFakeIdentity = (environmentId: EnvironmentId) =>
  ({ getEnvironmentId: Effect.succeed(environmentId) }) as ServerEnvironmentIdentity["Service"];

const makeFakeProjectStore = (projects: ReadonlySet<string>) =>
  ({
    get: (projectId: string) =>
      Effect.succeed(
        projects.has(projectId)
          ? Option.some({ projectId, deletedAt: null } as unknown as ProjectRow)
          : Option.none(),
      ),
  }) as unknown as ProjectStoreV2["Service"];

type StackOptions = {
  readonly router?: RouterSession.RouterSession["Service"];
  readonly provisioner?: Scheduler.DeskIsolationProvisioner["Service"];
  readonly isolationEnforced?: boolean;
  readonly perInstanceSlots?: number;
};

/**
 * The real team stack over one shared SqlClient: TeamService with the real Scheduler,
 * Recovery, TeamStore, ThreadBridge, PolicyStore and FileLeaseStore, plus the controllable
 * thread adapter. Building it twice over the same connection simulates a server restart
 * (fresh service state, same persisted rows and provider state).
 */
const makeTeamStack = (state: FakeState, options: StackOptions = {}) => {
  const storeLayer = TeamStore.layer;
  const leasesLayer = FileLeaseStore.layer;
  const policyLayer = PolicyStore.layer;
  const tmLayer = Layer.succeed(ThreadManagementService, makeFakeTm(state));
  const identityLayer = Layer.succeed(ServerEnvironmentIdentity, makeFakeIdentity(TEST_ENV));
  const projectsLayer = Layer.succeed(
    ProjectStoreV2,
    makeFakeProjectStore(new Set([TEST_PROJECT])),
  );
  const runtimeLayer = Layer.succeed(Scheduler.SchedulerRuntime, {
    wholeMachineSlots: () => Effect.succeed(4),
    perInstanceSlots: () => Effect.succeed(options.perInstanceSlots ?? 2),
    isolationEnforced: () => Effect.succeed(options.isolationEnforced ?? false),
    providerCapability: () =>
      Effect.succeed({ runtimeMode: false, toolAllowlist: false, resourceBounds: false }),
  });
  const bridgeLayer = ThreadBridge.layer.pipe(
    Layer.provideMerge(storeLayer),
    Layer.provide(tmLayer),
    Layer.provide(identityLayer),
    Layer.provide(projectsLayer),
  );
  const schedulerLayer = Scheduler.layer.pipe(
    Layer.provideMerge(storeLayer),
    Layer.provideMerge(leasesLayer),
    Layer.provideMerge(policyLayer),
    Layer.provideMerge(bridgeLayer),
    Layer.provide(Scheduler.plannerUnavailable),
    Layer.provide(runtimeLayer),
  );
  const recoveryLayer = Recovery.layer.pipe(
    Layer.provideMerge(storeLayer),
    Layer.provideMerge(leasesLayer),
    Layer.provideMerge(policyLayer),
    Layer.provideMerge(bridgeLayer),
  );
  const routerLayer =
    options.router !== undefined
      ? Layer.succeed(RouterSession.RouterSession, options.router)
      : RouterSession.layer.pipe(Layer.provide(tmLayer));
  const relayLayer = TeamRelay.layer.pipe(
    Layer.provideMerge(storeLayer),
    Layer.provideMerge(bridgeLayer),
    Layer.provide(TeamRelay.defaultConfigLayer),
  );
  const advisorLayer = AdvisorSession.layer.pipe(
    Layer.provide(tmLayer),
    Layer.provide(bridgeLayer),
    Layer.provide(identityLayer),
  );
  const base = TeamService.layer.pipe(
    Layer.provideMerge(storeLayer),
    Layer.provideMerge(bridgeLayer),
    Layer.provideMerge(schedulerLayer),
    Layer.provideMerge(recoveryLayer),
    Layer.provideMerge(policyLayer),
    Layer.provideMerge(routerLayer),
    Layer.provideMerge(relayLayer),
    Layer.provideMerge(advisorLayer),
    Layer.provide(identityLayer),
    Layer.provide(projectsLayer),
    Layer.provide(runtimeLayer),
    Layer.provide(Layer.succeed(ProviderRegistry, makeFakeProviders())),
  );
  return options.provisioner === undefined
    ? base
    : base.pipe(
        Layer.provide(Layer.succeed(Scheduler.DeskIsolationProvisioner, options.provisioner)),
      );
};

const sqlite = NodeSqliteClient.layer({ filename: ":memory:" });

/**
 * Provides the real team stack over the given scoped SqlClient. Using the same connection
 * twice builds two independent service graphs (a simulated restart).
 */
const withStack = <A, E, R>(
  state: FakeState,
  options: StackOptions | undefined,
  effect: Effect.Effect<A, E, R>,
  sql: SqlClient.SqlClient,
) =>
  effect.pipe(
    Effect.provide(
      Layer.provide(makeTeamStack(state, options), Layer.succeed(SqlClient.SqlClient, sql)),
    ),
  );

// ── C16 integration: real TeamService path ─────────────────────────────────────

it.effect("C16 两成员同实例任务真实并行：区间相交、双终态、无墙钟", () =>
  Effect.gen(function* () {
    yield* runMigrations();
    const sql = yield* SqlClient.SqlClient;
    const state = makeFakeState();
    const probe = makeProbe();
    // Simulated provider events: when the adapter begins handling a member's request, the
    // probe records it. A serial scheduler would only ever reach ONE member: the second
    // start never happens, `entered` stays pending and this test fails by timeout.
    state.onSend = (threadId) =>
      probe.start(threadId === memberThreadId(TEST_WORKSPACE, ROOM, "m1") ? "a" : "b");
    return yield* withStack(
      state,
      undefined,
      Effect.gen(function* () {
        const service = yield* TeamService.TeamService;
        const store = yield* TeamStore.TeamStore;
        yield* seedTeamWorkspace(["m1", "m2"]);
        // Realistic policy path: default C / level 1 write tasks ask for approval, so the
        // user switches the workspace to B first (documented in the acceptance record);
        // these tasks are read-only, so B admits them straight through policy.
        const policyReceipt = yield* service.command(
          deskCommandPayload({
            requestId: "policy-1",
            action: "policy",
            body: { mode: "B" },
          }),
          DESK_CTX,
        );
        assert.strictEqual(policyReceipt.id, "policy-1");
        // Two queued parallel same-instance tasks, both explicitly addressed.
        const drainFiber = yield* Effect.forkScoped(
          service.command(
            deskCommandPayload({
              requestId: "post-1",
              action: "post",
              body: {
                text: "Both members read and verify these documents in parallel",
                to: ["m1", "m2"],
                auto: false,
                tasks: [
                  { id: "t1", title: "T1", member: "m1", deps: [], reviewer: null, files: [] },
                  { id: "t2", title: "T2", member: "m2", deps: [], reviewer: null, files: [] },
                ],
              },
            }),
            DESK_CTX,
          ),
        );
        // Both members must enter the adapter; 5s is only the serial-implementation bound.
        yield* Effect.promise(() => probe.entered).pipe(Effect.timeout("5 seconds"));
        assert.deepEqual([...probe.started()].sort(), ["a", "b"]);
        // Both are in-flight: no span may end before the gate is released.
        assert.strictEqual(probe.spans.size, 0);
        probe.release();
        const receipt = yield* Fiber.join(drainFiber);
        assert.strictEqual(receipt.id, "post-1");
        // The recorded intervals genuinely intersect on the one monotonic counter.
        assert.strictEqual(overlap(probe.spans.get("a")!, probe.spans.get("b")!), true);
        // Both terminal events: delivery sent, task running, exactly one send per member.
        const deliveries = yield* sql<{ readonly member: string; readonly state: string }>`
          SELECT member, state FROM yc_delivery
          WHERE workspace = ${TEST_WORKSPACE} AND room = ${ROOM}
          ORDER BY member`;
        assert.deepEqual(
          deliveries.map((row) => [row.member, row.state]),
          [
            ["m1", "sent"],
            ["m2", "sent"],
          ],
        );
        const tasks = yield* store.readTasks(SCOPE);
        assert.deepEqual(tasks.map((task) => task.state).sort(), ["running", "running"]);
        assert.strictEqual(state.sendCalls, 2);
        assert.strictEqual(state.startCalls, 2);
        // Task-graph gating: no summary exists before every task is accepted.
        const summaries = yield* sql<{ readonly id: string }>`
          SELECT id FROM yc_event
          WHERE workspace = ${TEST_WORKSPACE} AND room = ${ROOM} AND id LIKE 'summary:%'`;
        assert.strictEqual(summaries.length, 0);
      }),
      sql,
    ).pipe(Effect.ensuring(Effect.sync(() => probe.release())));
  }).pipe(Effect.provide(sqlite)),
);

// ── Local-advisor team-design discussion (read-only roster drafts) ────────────────────────

it.effect("YC Desk 讨论顾问只生成草案：独立只读线程、规范化 Roster、可继续讨论且不执行原任务", () =>
  Effect.gen(function* () {
    yield* runMigrations();
    const sql = yield* SqlClient.SqlClient;
    const state = makeFakeState();
    state.advisorMessage = `\`\`\`json\n${JSON.stringify({
      reply: "建议一名协调者和一名分析师。",
      leader: "lead",
      members: [
        {
          id: "lead",
          name: "Lead",
          role: "Coordinator",
          prompt: "Coordinate the team.",
          instance: TEST_INSTANCE,
          model: "test-model",
          effort: "high",
          tools: ["read", " read ", ""],
          level: 2,
        },
        {
          id: "analyst",
          name: "Analyst",
          role: "Data analyst",
          prompt: "Inspect the data.",
          instance: TEST_INSTANCE,
          model: "not-a-real-model",
          effort: "",
          tools: [],
          level: 1,
        },
        {
          id: "ghost",
          name: "Ghost",
          role: "Unknown agent",
          prompt: "Should be dropped.",
          instance: "unknown-instance",
          model: "test-model",
          effort: "",
          tools: [],
          level: 1,
        },
      ],
    })}\n\`\`\``;
    return yield* withStack(
      state,
      undefined,
      Effect.gen(function* () {
        const service = yield* TeamService.TeamService;
        const first = yield* service.discuss(
          {
            projectId: TEST_PROJECT,
            room: ROOM,
            requestId: "advisor-turn-1",
            advisor: TEST_MODEL,
            goal: "Analyze the lab measurements and prepare the report.",
            message: "Please propose the roles and division of work.",
            history: [],
            draft: null,
          },
          DESK_CTX,
        );
        assert.strictEqual(first.reply, "建议一名协调者和一名分析师。");
        assert.deepStrictEqual(
          first.roster?.members.map((member) => member.id),
          ["lead", "analyst"],
        );
        // The hallucinated model falls back to the candidate's real model; unknown instances
        // are dropped, tools are trimmed/deduped, and the leader stays valid.
        assert.strictEqual(first.roster?.members[1]?.model, "test-model");
        assert.deepStrictEqual(first.roster?.members[0]?.tools, ["read"]);
        assert.strictEqual(first.roster?.leader, "lead");
        assert.strictEqual(state.sendCalls, 1);
        assert.strictEqual(state.threadCreates.length, 1);
        assert.strictEqual(state.threadCreates[0]!.branch, null);
        assert.strictEqual(state.threadCreates[0]!.worktreePath, null);
        const send = state.sendInputs[0]!;
        assert.strictEqual(send["freshContext"], true);
        assert.deepStrictEqual(send["modelSelection"], TEST_MODEL);
        assert.deepStrictEqual(send["attachments"], []);
        assert.isUndefined(send["outputSchema"]);
        const prompt = String(send["text"]);
        assert.include(prompt, "Analyze the lab measurements and prepare the report.");
        assert.include(prompt, "Please propose the roles and division of work.");
        assert.include(prompt, TEST_INSTANCE);
        assert.include(prompt, "must not execute the task");
        const advisorId = advisorThreadId(TEST_WORKSPACE, ROOM, TEST_INSTANCE, "test-model");
        const advisorThread = state.threads.get(advisorId);
        assert.isDefined(advisorThread);
        assert.strictEqual(advisorThread?.interactionMode, "plan");
        assert.strictEqual(advisorThread?.runtimeMode, "approval-required");
        // No task, request, delivery or event was created: discussion only proposes a draft.
        const counts = yield* sql<{
          readonly tasks: number;
          readonly requests: number;
          readonly deliveries: number;
          readonly events: number;
        }>`SELECT
          (SELECT COUNT(*) FROM yc_task) AS tasks,
          (SELECT COUNT(*) FROM yc_request) AS requests,
          (SELECT COUNT(*) FROM yc_delivery) AS deliveries,
          (SELECT COUNT(*) FROM yc_event) AS events`;
        assert.deepStrictEqual(counts[0], { tasks: 0, requests: 0, deliveries: 0, events: 0 });

        // Continuing the conversation reuses the independent thread, includes the prior
        // exchange and current draft, and can return a refined draft.
        state.advisorMessage = JSON.stringify({
          reply: "Updated draft with clearer responsibilities.",
          leader: "lead",
          members: [
            {
              id: "lead",
              name: "Lead",
              role: "Coordinator",
              prompt: "Coordinate and review.",
              instance: TEST_INSTANCE,
              model: "test-model",
              effort: "",
              tools: [],
              level: 2,
            },
          ],
        });
        const second = yield* service.discuss(
          {
            projectId: TEST_PROJECT,
            room: ROOM,
            requestId: "advisor-turn-2",
            advisor: TEST_MODEL,
            goal: "Analyze the lab measurements and prepare the report.",
            message: "Make the lead responsible for review too.",
            history: [
              { role: "user", text: "Please propose the roles and division of work." },
              { role: "advisor", text: first.reply },
            ],
            draft: first.roster,
          },
          DESK_CTX,
        );
        assert.strictEqual(second.reply, "Updated draft with clearer responsibilities.");
        assert.strictEqual(second.roster?.members.length, 1);
        assert.strictEqual(second.roster?.members[0]?.prompt, "Coordinate and review.");
        assert.strictEqual(state.sendCalls, 2);
        assert.strictEqual(state.threadCreates.length, 1);
        const prompt2 = String(state.sendInputs[1]!["text"]);
        assert.include(prompt2, "Conversation so far:");
        assert.include(prompt2, first.reply);
        assert.include(prompt2, "Make the lead responsible for review too.");
        assert.include(prompt2, '"leader":"lead"');
        assert.strictEqual(state.advisorWaitInputs.length, 2);
        assert.isUndefined(state.advisorWaitInputs[0]!["untilOutput"]);
      }),
      sql,
    );
  }).pipe(Effect.provide(sqlite)),
);

it.effect("YC Desk 讨论顾问拒绝未就绪顾问与未知模型，不创建线程也不发送", () =>
  Effect.gen(function* () {
    yield* runMigrations();
    const sql = yield* SqlClient.SqlClient;
    const state = makeFakeState();
    state.advisorOutput = { reply: "unused", leader: "", members: [] };
    return yield* withStack(
      state,
      undefined,
      Effect.gen(function* () {
        const service = yield* TeamService.TeamService;
        const base = {
          projectId: TEST_PROJECT,
          room: ROOM,
          requestId: "advisor-bad-1",
          goal: "Goal",
          message: "Hello",
          history: [],
          draft: null,
        } as const;
        const unknownInstance = yield* service
          .discuss(
            {
              ...base,
              advisor: {
                instanceId: ProviderInstanceId.make("unknown-instance"),
                model: "test-model",
              },
            },
            DESK_CTX,
          )
          .pipe(Effect.result);
        assert.isTrue(Result.isFailure(unknownInstance));
        if (Result.isFailure(unknownInstance)) {
          assert.strictEqual(unknownInstance.failure.code, "advisor");
        }
        const unknownModel = yield* service
          .discuss(
            {
              ...base,
              requestId: "advisor-bad-2",
              advisor: { instanceId: TEST_MODEL.instanceId, model: "not-a-model" },
            },
            DESK_CTX,
          )
          .pipe(Effect.result);
        assert.isTrue(Result.isFailure(unknownModel));
        if (Result.isFailure(unknownModel)) {
          assert.strictEqual(unknownModel.failure.code, "advisor");
        }
        const emptyMessage = yield* service
          .discuss(
            { ...base, requestId: "advisor-bad-3", advisor: TEST_MODEL, message: "   " },
            DESK_CTX,
          )
          .pipe(Effect.result);
        assert.isTrue(Result.isFailure(emptyMessage));
        if (Result.isFailure(emptyMessage)) {
          assert.strictEqual(emptyMessage.failure.code, "body");
        }
        assert.strictEqual(state.sendCalls, 0);
        assert.strictEqual(state.threadCreates.length, 0);
      }),
      sql,
    );
  }).pipe(Effect.provide(sqlite)),
);

it.effect("YC Desk 讨论顾问对篡改线程、无效输出、超时与发送失败故障关闭", () =>
  Effect.gen(function* () {
    yield* runMigrations();
    const sql = yield* SqlClient.SqlClient;
    const state = makeFakeState();
    state.advisorOutput = { reply: "ok", leader: "", members: [] };
    // A tampered advisor thread that is not the read-only contract must fail closed.
    state.threads.set(advisorThreadId(TEST_WORKSPACE, ROOM, TEST_INSTANCE, "test-model"), {
      projectId: TEST_PROJECT,
      interactionMode: "default",
      runtimeMode: "full-access",
      deletedAt: null,
    });
    return yield* withStack(
      state,
      undefined,
      Effect.gen(function* () {
        const service = yield* TeamService.TeamService;
        const input = {
          projectId: TEST_PROJECT,
          room: ROOM,
          requestId: "advisor-fail-1",
          advisor: TEST_MODEL,
          goal: "Goal",
          message: "Hello",
          history: [],
          draft: null,
        } as const;
        const tampered = yield* service.discuss(input, DESK_CTX).pipe(Effect.result);
        assert.isTrue(Result.isFailure(tampered));
        if (Result.isFailure(tampered)) assert.strictEqual(tampered.failure.code, "advisor");
        assert.strictEqual(state.sendCalls, 0);
        assert.strictEqual(state.threadCreates.length, 0);

        // Remove the tampered thread so the service can create the real read-only thread.
        state.threads.clear();
        state.advisorTimedOut = true;
        const timedOut = yield* service
          .discuss({ ...input, requestId: "advisor-fail-2" }, DESK_CTX)
          .pipe(Effect.result);
        assert.isTrue(Result.isFailure(timedOut));
        if (Result.isFailure(timedOut)) assert.strictEqual(timedOut.failure.code, "advisor");
        assert.strictEqual(state.sendCalls, 1);

        state.advisorTimedOut = false;
        state.advisorOutput = null;
        state.advisorMessage = "not valid json";
        const invalidOutput = yield* service
          .discuss({ ...input, requestId: "advisor-fail-3" }, DESK_CTX)
          .pipe(Effect.result);
        assert.isTrue(Result.isFailure(invalidOutput));
        if (Result.isFailure(invalidOutput)) {
          assert.strictEqual(invalidOutput.failure.code, "advisor");
        }

        state.advisorMessage = JSON.stringify({ reply: "ok", leader: "", members: [] });
        state.sendError = { _tag: "ThreadManagementFailure" };
        const sendFailed = yield* service
          .discuss({ ...input, requestId: "advisor-fail-4" }, DESK_CTX)
          .pipe(Effect.result);
        assert.isTrue(Result.isFailure(sendFailed));
        if (Result.isFailure(sendFailed)) assert.strictEqual(sendFailed.failure.code, "advisor");
        state.sendError = null;
      }),
      sql,
    );
  }).pipe(Effect.provide(sqlite)),
);

it.effect("YC Desk 连续发送两条非问句消息各自生成任务并投递，不因固定 task-1 冲突而丢失", () =>
  Effect.gen(function* () {
    yield* runMigrations();
    const sql = yield* SqlClient.SqlClient;
    const state = makeFakeState();
    return yield* withStack(
      state,
      undefined,
      Effect.gen(function* () {
        const service = yield* TeamService.TeamService;
        yield* seedTeamWorkspace(["m1", "m2"], null);
        const first = yield* service.command(
          deskCommandPayload({
            requestId: "post-a",
            revision: 0,
            body: {
              text: "做一份实验方案",
              to: ["m1"],
              auto: false,
              modelSelection: TEST_MODEL,
            },
          }),
          DESK_CTX,
        );
        assert.strictEqual(first.id, "post-a");
        assert.strictEqual(state.sendCalls, 1);
        const second = yield* service.command(
          deskCommandPayload({
            requestId: "post-b",
            revision: 0,
            body: {
              text: "再补充一份实验方案",
              to: ["m2"],
              auto: false,
              modelSelection: TEST_MODEL,
            },
          }),
          DESK_CTX,
        );
        assert.strictEqual(second.id, "post-b");
        assert.strictEqual(state.sendCalls, 2);
        const tasks = yield* sql<{ readonly id: string }>`
          SELECT id FROM yc_task WHERE workspace = ${TEST_WORKSPACE} AND room = ${ROOM}
          AND id LIKE 'task:%' ORDER BY id`;
        assert.strictEqual(tasks.length, 2);
        assert.strictEqual(new Set(tasks.map((row) => row.id)).size, 2);
        const deliveries = yield* sql<{ readonly msg: string }>`
          SELECT msg FROM yc_delivery WHERE workspace = ${TEST_WORKSPACE} AND room = ${ROOM}`;
        assert.strictEqual(deliveries.length, 2);
        assert.strictEqual(new Set(deliveries.map((row) => row.msg)).size, 2);
        // A follow-up to the already-busy member queues (never lost) and still publishes an
        // immediate user-message event so the timeline shows what was sent while it waits.
        const third = yield* service.command(
          deskCommandPayload({
            requestId: "post-c",
            revision: 0,
            body: {
              text: "第三个复杂请求",
              to: ["m1"],
              auto: false,
              modelSelection: TEST_MODEL,
            },
          }),
          DESK_CTX,
        );
        assert.strictEqual(third.id, "post-c");
        assert.strictEqual(state.sendCalls, 2);
        const queuedTasks = yield* sql<{ readonly id: string }>`
          SELECT id FROM yc_task WHERE workspace = ${TEST_WORKSPACE} AND room = ${ROOM}
          AND id LIKE 'task:%'`;
        assert.strictEqual(queuedTasks.length, 3);
        const postEvents = yield* sql<{ readonly body: string }>`
          SELECT body FROM yc_event
          WHERE workspace = ${TEST_WORKSPACE} AND room = ${ROOM} AND id = 'post:post-c'`;
        assert.strictEqual(postEvents.length, 1);
        const postBody = JSON.parse(postEvents[0]!.body) as {
          readonly type: string;
          readonly text: string;
        };
        assert.strictEqual(postBody.type, "post");
        assert.strictEqual(postBody.text, "第三个复杂请求");
        const deliveriesAfterQueue = yield* sql<{ readonly msg: string }>`
          SELECT msg FROM yc_delivery WHERE workspace = ${TEST_WORKSPACE} AND room = ${ROOM}`;
        assert.strictEqual(deliveriesAfterQueue.length, 2);
      }),
      sql,
    );
  }).pipe(Effect.provide(sqlite)),
);

it.effect("YC Desk 排队任务可停止且恢复团队后自动排水启动", () =>
  Effect.gen(function* () {
    yield* runMigrations();
    const sql = yield* SqlClient.SqlClient;
    const state = makeFakeState();
    return yield* withStack(
      state,
      undefined,
      Effect.gen(function* () {
        const service = yield* TeamService.TeamService;
        const store = yield* TeamStore.TeamStore;
        yield* seedTeamWorkspace(["m1"], "m1");
        // Pause the room so the next complex request stays queued.
        yield* service.command(
          deskCommandPayload({ requestId: "pause-1", action: "stop", body: {} }),
          DESK_CTX,
        );
        yield* service.command(
          deskCommandPayload({
            requestId: "q-1",
            revision: 0,
            body: { text: "排队任务一", to: ["m1"], auto: false, modelSelection: TEST_MODEL },
          }),
          DESK_CTX,
        );
        assert.strictEqual(state.sendCalls, 0);
        const queued = (yield* store.readTasks(SCOPE)).find((task) => task.title === "排队任务一");
        assert.isDefined(queued);
        assert.strictEqual(queued?.state, "queued");
        // Stop the never-started task: it is cancelled in place (not a false stopping).
        const stopped = yield* service.command(
          deskCommandPayload({
            requestId: "cancel-q-1",
            revision: 0,
            action: "stop",
            body: { taskId: queued!.id, attempt: queued!.attempt },
          }),
          DESK_CTX,
        );
        assert.strictEqual(stopped.id, "cancel-q-1");
        const failed = yield* store.readTask(SCOPE, queued!.id);
        assert.strictEqual(failed.state, "failed");
        assert.strictEqual(failed.error, "stopped");
        // A second task queued while paused starts when the room is resumed.
        yield* service.command(
          deskCommandPayload({
            requestId: "q-2",
            revision: 0,
            body: { text: "排队任务二", to: ["m1"], auto: false, modelSelection: TEST_MODEL },
          }),
          DESK_CTX,
        );
        assert.strictEqual(state.sendCalls, 0);
        yield* service.command(
          deskCommandPayload({ requestId: "resume-1", action: "resume", body: {} }),
          DESK_CTX,
        );
        const started = (yield* store.readTasks(SCOPE)).find((task) => task.title === "排队任务二");
        assert.isDefined(started);
        assert.strictEqual(started?.state, "running");
        assert.strictEqual(state.sendCalls, 1);
      }),
      sql,
    );
  }).pipe(Effect.provide(sqlite)),
);

it.effect("YC Desk 停止中的任务再次停止会探测终态并完成 stopped", () =>
  Effect.gen(function* () {
    yield* runMigrations();
    const sql = yield* SqlClient.SqlClient;
    const state = makeFakeState();
    return yield* withStack(
      state,
      undefined,
      Effect.gen(function* () {
        const service = yield* TeamService.TeamService;
        const store = yield* TeamStore.TeamStore;
        yield* seedTeamWorkspace(["m1"], "m1");
        yield* service.command(
          deskCommandPayload({
            requestId: "run-1",
            revision: 0,
            body: { text: "运行中的任务", to: ["m1"], auto: false, modelSelection: TEST_MODEL },
          }),
          DESK_CTX,
        );
        const running = (yield* store.readTasks(SCOPE)).find(
          (task) => task.title === "运行中的任务",
        );
        assert.isDefined(running);
        assert.strictEqual(running?.state, "running");
        // First stop requests interrupt: state becomes stopping (not falsely terminal).
        yield* service.command(
          deskCommandPayload({
            requestId: "stop-run-1",
            revision: 0,
            action: "stop",
            body: { taskId: running!.id, attempt: running!.attempt },
          }),
          DESK_CTX,
        );
        assert.strictEqual((yield* store.readTask(SCOPE, running!.id)).state, "stopping");
        // The provider run has finished (e.g. after a restart): stopping again finalizes it.
        for (const [id, run] of state.runs) {
          state.runs.set(id, { id: run.id, status: "cancelled" });
        }
        yield* service.command(
          deskCommandPayload({
            requestId: "stop-run-2",
            revision: 0,
            action: "stop",
            body: { taskId: running!.id, attempt: running!.attempt },
          }),
          DESK_CTX,
        );
        const stopped = yield* store.readTask(SCOPE, running!.id);
        assert.strictEqual(stopped.state, "failed");
        assert.strictEqual(stopped.error, "stopped");
        assert.strictEqual(state.sendCalls, 1);
      }),
      sql,
    );
  }).pipe(Effect.provide(sqlite)),
);

it.effect("C16 无负责人固定点名只投点名成员；自动路由歧义等待不投递", () =>
  Effect.gen(function* () {
    yield* runMigrations();
    const sql = yield* SqlClient.SqlClient;
    const state = makeFakeState();
    // An ambiguous/unavailable router answers null: the post waits for the user.
    const router: RouterSession.RouterSession["Service"] = {
      route: () => Effect.succeed(null),
      invalidate: () => Effect.void,
    } as unknown as RouterSession.RouterSession["Service"];
    return yield* withStack(
      state,
      { router },
      Effect.gen(function* () {
        const service = yield* TeamService.TeamService;
        yield* seedTeamWorkspace(["m1", "m2"]); // no leader
        // Fixed explicit naming resolves exactly the named member.
        const named = yield* service.command(
          deskCommandPayload({
            requestId: "req-m1",
            body: { text: "Check this?", to: ["m1"], auto: false },
          }),
          DESK_CTX,
        );
        assert.strictEqual(named.id, "req-m1");
        assert.strictEqual(state.sendCalls, 1);
        const rows = yield* sql<{ readonly member: string }>`
          SELECT member FROM yc_delivery
          WHERE workspace = ${TEST_WORKSPACE} AND room = ${ROOM} ORDER BY member`;
        assert.deepEqual(
          rows.map((row) => row.member),
          ["m1"],
        );
        // Auto with no target and no leader: the router cannot decide → no delivery at all.
        const parked = yield* service.command(
          deskCommandPayload({
            requestId: "req-auto",
            body: {
              text: "This is a long and complex request that needs the whole team to weigh in carefully before anything is dispatched at all",
              to: [],
              auto: true,
            },
          }),
          DESK_CTX,
        );
        assert.strictEqual(parked.id, "req-auto");
        assert.strictEqual(state.sendCalls, 1); // nothing delivered
        assert.strictEqual(state.startCalls, 1);
      }),
      sql,
    );
  }).pipe(Effect.provide(sqlite)),
);

it.effect("C16 成员间恰好一次交接、回放幂等与接力封顶", () =>
  Effect.gen(function* () {
    yield* runMigrations();
    const sql = yield* SqlClient.SqlClient;
    const state = makeFakeState();
    return yield* withStack(
      state,
      undefined,
      Effect.gen(function* () {
        const store = yield* TeamStore.TeamStore;
        const relay = yield* TeamRelay.TeamRelay;
        yield* seedTeamWorkspace(["m1", "m2"]);
        yield* store.bindThread(SCOPE, "m1", memberThreadId(TEST_WORKSPACE, ROOM, "m1"));
        const send = (requestId: string) =>
          relay.send({
            environmentId: TEST_ENV,
            projectId: TEST_PROJECT,
            callerThreadId: memberThreadId(TEST_WORKSPACE, ROOM, "m1"),
            modelSelection: TEST_MODEL,
            branch: null,
            worktreePath: null,
            createdBy: "agent",
            creationSource: "server",
            kind: "mention",
            targetMemberId: "m2",
            text: "please verify",
            replyTo: null,
            clientRequestId: requestId,
          });
        const first = yield* send("req-h1");
        assert.strictEqual(first.delivered, true);
        assert.strictEqual(first.paused, false);
        assert.strictEqual(first.depth, 0);
        assert.strictEqual(state.sendCalls, 1);
        // Receipt idempotency: replaying the same handoff never delivers a second time.
        const replay = yield* send("req-h1");
        assert.strictEqual(replay.delivered, true);
        assert.strictEqual(state.sendCalls, 1);
        // The auto-relay chain caps at DEFAULT_RELAY_CAP (4): depths 1..3 still wake.
        const second = yield* send("req-h2");
        const third = yield* send("req-h3");
        const fourth = yield* send("req-h4");
        assert.strictEqual(second.delivered, true);
        assert.strictEqual(third.delivered, true);
        assert.strictEqual(fourth.delivered, true);
        assert.strictEqual(state.sendCalls, 4);
        // Depth 4 reaches the cap: the chain pauses, nothing is delivered.
        const capped = yield* send("req-h5");
        assert.strictEqual(capped.paused, true);
        assert.strictEqual(capped.delivered, false);
        assert.strictEqual(state.sendCalls, 4);
        // Exactly one handoff event per send; the capped one still has its event.
        const events = yield* sql<{ readonly id: string }>`
          SELECT id FROM yc_event
          WHERE workspace = ${TEST_WORKSPACE} AND room = ${ROOM} AND id LIKE 'handoff:%'
          ORDER BY id`;
        assert.strictEqual(events.length, 5);
        // A user turn boundary resets the chain; the next handoff wakes again.
        yield* relay.reset(SCOPE);
        const afterReset = yield* send("req-h6");
        assert.strictEqual(afterReset.paused, false);
        assert.strictEqual(afterReset.delivered, true);
        assert.strictEqual(state.sendCalls, 5);
      }),
      sql,
    );
  }).pipe(Effect.provide(sqlite)),
);

it.effect("C16 汇总门控：依赖与验收全部完成后才生成唯一汇总", () =>
  Effect.gen(function* () {
    yield* runMigrations();
    const sql = yield* SqlClient.SqlClient;
    const state = makeFakeState();
    return yield* withStack(
      state,
      undefined,
      Effect.gen(function* () {
        const store = yield* TeamStore.TeamStore;
        const scheduler = yield* Scheduler.Scheduler;
        const policy = yield* PolicyStore.PolicyStore;
        yield* seedTeamWorkspace(["m1", "m2"]);
        yield* policy.setPolicy({
          actor: { kind: "user", auth: "session:test-user" },
          workspace: TEST_WORKSPACE,
          mode: "B",
        });
        yield* store.createTasks(SCOPE, [
          { id: "a", title: "A", member: "m1", deps: [], reviewer: null, files: [] },
          { id: "b", title: "B", member: "m2", deps: ["a"], reviewer: null, files: [] },
        ]);
        const request = dispatchRequest(["m1", "m2"], null);
        // Only a starts: b is blocked until a's review completes.
        const first = yield* scheduler.drain(request);
        assert.deepEqual(
          first.started.map((started) => started.task.id),
          ["a"],
        );
        yield* scheduler.complete({
          scope: SCOPE,
          taskId: "a",
          attempt: 1,
          revision: (yield* store.readTask(SCOPE, "a")).revision,
          artifact: "a.md",
        });
        yield* scheduler.review({
          scope: SCOPE,
          taskId: "a",
          attempt: 1,
          revision: (yield* store.readTask(SCOPE, "a")).revision,
          accepted: true,
          opinion: "",
        });
        // a is accepted but b is not: no summary yet.
        let summaries = yield* sql<{ readonly id: string; readonly body: string }>`
          SELECT id, body FROM yc_event
          WHERE workspace = ${TEST_WORKSPACE} AND room = ${ROOM} AND id LIKE 'summary:%'`;
        assert.strictEqual(summaries.length, 0);
        // b becomes ready only after a's acceptance, then runs and is accepted.
        const second = yield* scheduler.drain(request);
        assert.deepEqual(
          second.started.map((started) => started.task.id),
          ["b"],
        );
        yield* scheduler.complete({
          scope: SCOPE,
          taskId: "b",
          attempt: 1,
          revision: (yield* store.readTask(SCOPE, "b")).revision,
          artifact: "b.md",
        });
        const reviewed = yield* scheduler.review({
          scope: SCOPE,
          taskId: "b",
          attempt: 1,
          revision: (yield* store.readTask(SCOPE, "b")).revision,
          accepted: true,
          opinion: "",
        });
        assert.strictEqual(reviewed.summary, true);
        summaries = yield* sql<{ readonly id: string; readonly body: string }>`
          SELECT id, body FROM yc_event
          WHERE workspace = ${TEST_WORKSPACE} AND room = ${ROOM} AND id LIKE 'summary:%'`;
        assert.strictEqual(summaries.length, 1);
        assert.strictEqual(summaries[0]!.id, "summary:b");
        const body = JSON.parse(summaries[0]!.body) as {
          readonly type: string;
          readonly accepted: readonly string[];
        };
        assert.strictEqual(body.type, "summary");
        assert.deepEqual(body.accepted, ["a", "b"]);
        // A duplicate review never emits a second summary.
        const duplicate = yield* scheduler.review({
          scope: SCOPE,
          taskId: "b",
          attempt: 1,
          revision: (yield* store.readTask(SCOPE, "b")).revision,
          accepted: true,
          opinion: "",
        });
        assert.strictEqual(duplicate.changed, false);
        const again = yield* sql<{ readonly count: number }>`
          SELECT COUNT(*) AS count FROM yc_event
          WHERE workspace = ${TEST_WORKSPACE} AND room = ${ROOM} AND id LIKE 'summary:%'`;
        assert.strictEqual(again[0]!.count, 1);
        assert.strictEqual(state.sendCalls, 2);
      }),
      sql,
    );
  }).pipe(Effect.provide(sqlite)),
);

// ── C16 integration: stop, restart reconciliation, recovery errors ─────────────

const recoveryScope = (): Recovery.RecoveryScope => ({
  scope: SCOPE,
  environmentId: TEST_ENV,
  projectId: TEST_PROJECT,
});

it.effect("C16 停止运行任务进入 stopping；重启后只重放确证未发送的投递", () =>
  Effect.gen(function* () {
    yield* runMigrations();
    const sql = yield* SqlClient.SqlClient;
    const state = makeFakeState();
    return yield* withStack(
      state,
      undefined,
      Effect.gen(function* () {
        const store = yield* TeamStore.TeamStore;
        const scheduler = yield* Scheduler.Scheduler;
        const recovery = yield* Recovery.Recovery;
        const policy = yield* PolicyStore.PolicyStore;
        yield* seedTeamWorkspace(["m1", "m2"]);
        yield* policy.setPolicy({
          actor: { kind: "user", auth: "session:test-user" },
          workspace: TEST_WORKSPACE,
          mode: "B",
        });
        yield* store.createTasks(SCOPE, [
          { id: "a", title: "A", member: "m1", deps: [], reviewer: null, files: [] },
        ]);
        const started = yield* scheduler.drain(dispatchRequest(["m1", "m2"], null));
        assert.strictEqual(started.started.length, 1);
        assert.strictEqual(state.startCalls, 1);

        // Stop: the provider accepts the interrupt → the task moves to stopping, never a
        // fabricated success while the run's fate is unconfirmed.
        const paused = yield* recovery.pause(recoveryScope());
        assert.strictEqual(paused.closed, true);
        assert.strictEqual(paused.tasks[0]!.kind, "stopping");
        assert.strictEqual((yield* store.readTask(SCOPE, "a")).state, "stopping");
        assert.strictEqual(yield* store.isPaused(SCOPE), true);
        assert.strictEqual(state.interruptCalls.length, 1);

        // ── Restart: a fresh service graph over the SAME connection (provider state and
        // persisted rows survive; in-memory service state is rebuilt). ──
        return yield* withStack(
          state,
          undefined,
          Effect.gen(function* () {
            const store2 = yield* TeamStore.TeamStore;
            const recovery2 = yield* Recovery.Recovery;
            // d1: a pending delivery whose send never reached the provider (proven neverSent).
            yield* store2.reserve({
              scope: SCOPE,
              message: "pending-1",
              text: "hello",
              member: "m1",
              attempt: 1,
              thread: memberThreadId(TEST_WORKSPACE, ROOM, "m1"),
              command: sendCommandId(TEST_WORKSPACE, ROOM, "pending-1", "m1", 1),
              projectId: TEST_PROJECT,
              modelSelection: TEST_MODEL,
              createdBy,
              creationSource,
            });
            // d2: a receipt exists but the run id was lost → uncertain, never blindly retried.
            const uncKey: TeamStore.Attempt = {
              workspace: TEST_WORKSPACE,
              room: ROOM,
              message: "unc-1",
              member: "m2",
              attempt: 1,
              revision: 0,
            };
            yield* store2.reserve({
              scope: SCOPE,
              message: "unc-1",
              text: "hello",
              member: "m2",
              attempt: 1,
              thread: memberThreadId(TEST_WORKSPACE, ROOM, "m2"),
              command: sendCommandId(TEST_WORKSPACE, ROOM, "unc-1", "m2", 1),
              projectId: TEST_PROJECT,
              modelSelection: TEST_MODEL,
              createdBy,
              creationSource,
            });
            state.receipts.add(sendCommandId(TEST_WORKSPACE, ROOM, "unc-1", "m2", 1));
            yield* store2.record(uncKey, null, "uncertain");

            const result = yield* recovery2.recover(recoveryScope());
            // Only the proven-neverSent row is dispatched; uncertain and active stay put.
            // Phase A already sent once (task a); exactly one NEW send happens here.
            const sendsAfterPhaseA = 1;
            assert.strictEqual(result.dispatched, 1);
            assert.strictEqual(result.uncertain, 1);
            assert.strictEqual(result.active, 1);
            assert.strictEqual(state.sendCalls, sendsAfterPhaseA + 1);
            assert.strictEqual(state.startCalls, 2); // run:2 — the recovered send
            // Duplicate receipts are never re-delivered: recovering again dispatches nothing.
            const replay = yield* recovery2.recover(recoveryScope());
            assert.strictEqual(replay.dispatched, 0);
            assert.strictEqual(state.sendCalls, sendsAfterPhaseA + 1);
          }),
          sql,
        );
      }),
      sql,
    );
  }).pipe(Effect.provide(sqlite)),
);

it.effect("C16 ACP 中断错误保留同一会话，不新建替代线程", () =>
  Effect.gen(function* () {
    yield* runMigrations();
    const sql = yield* SqlClient.SqlClient;
    const state = makeFakeState();
    state.interruptError = { _tag: "AcpRequestError", code: -32603, errorMessage: "session lost" };
    return yield* withStack(
      state,
      undefined,
      Effect.gen(function* () {
        const store = yield* TeamStore.TeamStore;
        const scheduler = yield* Scheduler.Scheduler;
        const recovery = yield* Recovery.Recovery;
        const policy = yield* PolicyStore.PolicyStore;
        yield* seedTeamWorkspace(["m1"]);
        yield* policy.setPolicy({
          actor: { kind: "user", auth: "session:test-user" },
          workspace: TEST_WORKSPACE,
          mode: "B",
        });
        yield* store.createTasks(SCOPE, [
          { id: "a", title: "A", member: "m1", deps: [], reviewer: null, files: [] },
        ]);
        yield* scheduler.drain(dispatchRequest(["m1"], null));
        const result = yield* recovery.pause(recoveryScope()).pipe(Effect.result);
        assert.isTrue(Result.isFailure(result));
        if (Result.isFailure(result)) {
          assert.strictEqual(result.failure._tag, "RecoveryRetrySameSessionError");
        }
        // The original session was kept: one interrupt attempt, zero new threads created.
        assert.strictEqual(state.createCalls, 1); // only the original member thread
        assert.strictEqual(state.interruptCalls.length, 1);
      }),
      sql,
    );
  }).pipe(Effect.provide(sqlite)),
);

it.effect("C16 ACP 恢复错误保留同一会话，不新建替代会话", () =>
  Effect.gen(function* () {
    yield* runMigrations();
    const sql = yield* SqlClient.SqlClient;
    const state = makeFakeState();
    state.sendError = { _tag: "ProviderAdapterResumeThreadError" };
    state.threads.set(memberThreadId(TEST_WORKSPACE, ROOM, "m1"), {
      projectId: TEST_PROJECT,
      interactionMode: "default",
      runtimeMode: "full-access",
      deletedAt: null,
    });
    state.receipts.add(createThreadCommandId(TEST_WORKSPACE, ROOM, "m1"));
    return yield* withStack(
      state,
      undefined,
      Effect.gen(function* () {
        const store = yield* TeamStore.TeamStore;
        const recovery = yield* Recovery.Recovery;
        yield* seedTeamWorkspace(["m1"]);
        yield* store.reserve({
          scope: SCOPE,
          message: "msg-1",
          text: "hello",
          member: "m1",
          attempt: 1,
          thread: memberThreadId(TEST_WORKSPACE, ROOM, "m1"),
          command: sendCommandId(TEST_WORKSPACE, ROOM, "msg-1", "m1", 1),
          projectId: TEST_PROJECT,
          modelSelection: TEST_MODEL,
          createdBy,
          creationSource,
        });
        const result = yield* recovery.recover(recoveryScope()).pipe(Effect.result);
        assert.isTrue(Result.isFailure(result));
        if (Result.isFailure(result)) {
          assert.strictEqual(result.failure._tag, "RecoveryRetrySameSessionError");
        }
        // No replacement session/thread was started: the retry stays on the same session.
        assert.strictEqual(state.createCalls, 0);
        assert.strictEqual(state.sendCalls, 1);
      }),
      sql,
    );
  }).pipe(Effect.provide(sqlite)),
);

it.effect("C16 重复命令回放原收据且只执行一次副作用", () =>
  Effect.gen(function* () {
    yield* runMigrations();
    const sql = yield* SqlClient.SqlClient;
    const state = makeFakeState();
    return yield* withStack(
      state,
      undefined,
      Effect.gen(function* () {
        const service = yield* TeamService.TeamService;
        const store = yield* TeamStore.TeamStore;
        const bridge = yield* ThreadBridge.ThreadBridge;
        yield* seedTeamWorkspace(["m1", "m2"]);
        const payload = deskCommandPayload({
          requestId: "req-1",
          body: { text: "Check this?", to: ["m1"], auto: false },
        });
        const first = yield* service.command(payload, DESK_CTX);
        assert.strictEqual(first.id, "req-1");
        assert.strictEqual(state.sendCalls, 1);
        // The same requestId and body replays the original receipt: no second send.
        const replay = yield* service.command(payload, DESK_CTX);
        assert.strictEqual(replay.id, "req-1");
        assert.strictEqual(state.sendCalls, 1);
        // The bridge replays an already-sent delivery without a second run.
        const replayed = yield* bridge.deliver({
          environmentId: TEST_ENV,
          workspace: TEST_WORKSPACE,
          room: ROOM,
          message: "post:req-1",
          text: "Check this?",
          member: "m1",
          attempt: 1,
          projectId: TEST_PROJECT,
          modelSelection: TEST_MODEL,
          branch: null,
          worktreePath: null,
          createdBy,
          creationSource,
        });
        assert.strictEqual(replayed.status, "replayed");
        assert.strictEqual(state.sendCalls, 1);
        // An uncertain row (receipt without a recoverable run) is never blindly retried.
        const uncKey: TeamStore.Attempt = {
          workspace: TEST_WORKSPACE,
          room: ROOM,
          message: "unc-1",
          member: "m2",
          attempt: 1,
          revision: 0,
        };
        yield* store.reserve({
          scope: SCOPE,
          message: "unc-1",
          text: "hello",
          member: "m2",
          attempt: 1,
          thread: memberThreadId(TEST_WORKSPACE, ROOM, "m2"),
          command: sendCommandId(TEST_WORKSPACE, ROOM, "unc-1", "m2", 1),
          projectId: TEST_PROJECT,
          modelSelection: TEST_MODEL,
          createdBy,
          creationSource,
        });
        state.receipts.add(sendCommandId(TEST_WORKSPACE, ROOM, "unc-1", "m2", 1));
        yield* store.record(uncKey, null, "uncertain");
        const recovery = yield* Recovery.Recovery;
        const result = yield* recovery.recover(recoveryScope());
        assert.strictEqual(result.uncertain, 1);
        assert.strictEqual(state.sendCalls, 1);
      }),
      sql,
    );
  }).pipe(Effect.provide(sqlite)),
);

// ── C16 integration: policy/approval, file leases, isolation provisioning ──────

it.effect("C16 审批与策略流：C/L1 写任务待批，快照批准后运行", () =>
  Effect.gen(function* () {
    yield* runMigrations();
    const sql = yield* SqlClient.SqlClient;
    const state = makeFakeState();
    // A provider that enforces isolation: writes run directly, no worktree needed.
    return yield* withStack(
      state,
      { isolationEnforced: true },
      Effect.gen(function* () {
        const service = yield* TeamService.TeamService;
        const store = yield* TeamStore.TeamStore;
        const scheduler = yield* Scheduler.Scheduler;
        yield* seedTeamWorkspace(["m1"], "m1");
        yield* store.createTasks(SCOPE, [
          {
            id: "t1",
            title: "W1",
            member: "m1",
            deps: [],
            reviewer: null,
            files: [{ path: "D:\\P\\x.md", write: true }],
          },
        ]);
        // Default policy C / level 1: a write task asks before it may claim.
        const blocked = yield* scheduler.drain(dispatchRequest(["m1"], "m1"));
        assert.deepEqual(
          blocked.blocked.map((entry) => entry.reason),
          ["awaiting-approval"],
        );
        assert.strictEqual(state.sendCalls, 0);
        // The snapshot exposes the server's own approval fields; the client never fabricates.
        const snapshot = yield* service.setup({ projectId: "project:test", room: ROOM }, DESK_CTX);
        const approval = snapshot.tasks[0]!.approval;
        assert.notStrictEqual(approval, null);
        const receipt = yield* service.command(
          deskCommandPayload({
            requestId: "req-approve",
            action: "approve",
            body: {
              taskId: "t1",
              attempt: 1,
              actionDigest: approval!.actionDigest,
              planVersion: approval!.planVersion,
              expiresAt: approval!.expiresAt,
            },
          }),
          DESK_CTX,
        );
        assert.strictEqual(receipt.id, "req-approve");
        assert.strictEqual((yield* store.readTask(SCOPE, "t1")).state, "running");
        assert.strictEqual(state.sendCalls, 1);
      }),
      sql,
    );
  }).pipe(Effect.provide(sqlite)),
);

it.effect("C16 文件租约冲突：同一文件第二个任务排队，只启动一个", () =>
  Effect.gen(function* () {
    yield* runMigrations();
    const sql = yield* SqlClient.SqlClient;
    const state = makeFakeState();
    return yield* withStack(
      state,
      { isolationEnforced: true },
      Effect.gen(function* () {
        const store = yield* TeamStore.TeamStore;
        const scheduler = yield* Scheduler.Scheduler;
        const policy = yield* PolicyStore.PolicyStore;
        yield* seedTeamWorkspace(["m1"], "m1");
        yield* policy.setPolicy({
          actor: { kind: "user", auth: "session:test-user" },
          workspace: TEST_WORKSPACE,
          mode: "B",
        });
        yield* store.createTasks(SCOPE, [
          {
            id: "t1",
            title: "W1",
            member: "m1",
            deps: [],
            reviewer: null,
            files: [{ path: "D:\\P\\x.md", write: true }],
          },
          {
            id: "t2",
            title: "W2",
            member: "m1",
            deps: [],
            reviewer: null,
            files: [{ path: "D:\\P\\x.md", write: true }],
          },
        ]);
        const result = yield* scheduler.drain(dispatchRequest(["m1"], "m1"));
        assert.deepEqual(
          result.started.map((started) => started.task.id),
          ["t1"],
        );
        // t2 holds the same file: the lease queues it instead of a concurrent write.
        assert.strictEqual(result.queued.includes("t2"), true);
        assert.strictEqual((yield* store.readTask(SCOPE, "t2")).state, "queued");
        assert.strictEqual(state.sendCalls, 1);
      }),
      sql,
    );
  }).pipe(Effect.provide(sqlite)),
);

it.effect("C16 隔离供给：写任务经模拟供给器获得隔离工作树，绝不写共享树", () =>
  Effect.gen(function* () {
    yield* runMigrations();
    const sql = yield* SqlClient.SqlClient;
    const state = makeFakeState();
    // Simulated isolation provisioner: hands out a fixed committed-HEAD checkout; no real
    // git or filesystem is touched, so the shared tree is never written by the test.
    const provisioner: Scheduler.DeskIsolationProvisioner["Service"] = {
      provision: () =>
        Effect.succeed({ branch: "yc-desk/task/t1-1", worktreePath: "C:\\yc\\wt-t1" }),
    } as unknown as Scheduler.DeskIsolationProvisioner["Service"];
    return yield* withStack(
      state,
      { provisioner, isolationEnforced: false },
      Effect.gen(function* () {
        const store = yield* TeamStore.TeamStore;
        const scheduler = yield* Scheduler.Scheduler;
        const policy = yield* PolicyStore.PolicyStore;
        yield* seedTeamWorkspace(["m1"], "m1");
        yield* policy.setPolicy({
          actor: { kind: "user", auth: "session:test-user" },
          workspace: TEST_WORKSPACE,
          mode: "B",
        });
        yield* store.createTasks(SCOPE, [
          {
            id: "t1",
            title: "W1",
            member: "m1",
            deps: [],
            reviewer: null,
            files: [{ path: "D:\\P\\x.md", write: true }],
          },
        ]);
        const result = yield* scheduler.drain(dispatchRequest(["m1"], "m1"));
        assert.deepEqual(
          result.started.map((started) => started.task.id),
          ["t1"],
        );
        // The created thread carries the provisioned branch/worktree metadata.
        assert.strictEqual(state.threadCreates.length, 1);
        assert.strictEqual(state.threadCreates[0]!.branch, "yc-desk/task/t1-1");
        assert.strictEqual(state.threadCreates[0]!.worktreePath, "C:\\yc\\wt-t1");
        // The persisted delivery event records the same isolation metadata for recovery.
        const rows = yield* sql<{ readonly body: string }>`
          SELECT body FROM yc_event
          WHERE workspace = ${TEST_WORKSPACE} AND room = ${ROOM} AND id = 'task:t1'`;
        const body = JSON.parse(rows[0]!.body) as {
          readonly branch: string | null;
          readonly worktreePath: string | null;
        };
        assert.strictEqual(body.branch, "yc-desk/task/t1-1");
        assert.strictEqual(body.worktreePath, "C:\\yc\\wt-t1");
        assert.strictEqual(state.sendCalls, 1);
      }),
      sql,
    );
  }).pipe(Effect.provide(sqlite)),
);
