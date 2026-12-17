import { assert, it } from "@effect/vitest";
import * as NodeSqliteClient from "@t3tools/shared/nodeSqliteClient";
import {
  EnvironmentId,
  ProjectId,
  ProviderInstanceId,
  RunId,
  type ModelSelection,
  type OrchestrationV2Actor,
  type OrchestrationV2CreationSource,
} from "@t3tools/contracts";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Fiber from "effect/Fiber";
import * as Layer from "effect/Layer";
import * as SqlClient from "effect/sql/SqlClient";
import { expect, test } from "vite-plus/test";

import { runMigrations } from "../persistence/Migrations.ts";
import { memberThreadId, sendCommandId } from "./Delivery.ts";
import * as FileLeaseStore from "./FileLeaseStore.ts";
import * as PolicyStore from "./PolicyStore.ts";
import { ready, type Job } from "./ReadyTasks.ts";
import * as Scheduler from "./Scheduler.ts";
import * as TeamStore from "./TeamStore.ts";
import * as ThreadBridge from "./ThreadBridge.ts";

const TEST_ENV = EnvironmentId.make("env:test");
const TEST_PROJECT = ProjectId.make("project:test");
const TEST_WORKSPACE = `${TEST_ENV}:${TEST_PROJECT}`;
const TEST_MODEL: ModelSelection = {
  instanceId: ProviderInstanceId.make("test"),
  model: "test-model",
};
const createdBy: OrchestrationV2Actor = "agent";
const creationSource: OrchestrationV2CreationSource = "server";
const SCOPE: TeamStore.TeamScope = { workspace: TEST_WORKSPACE, room: "r" };

const M1: Scheduler.MemberRef = { id: "m1", instance: "inst-1", level: 2 };
const M2: Scheduler.MemberRef = { id: "m2", instance: "inst-1", level: 2 };

const makeRequest = (
  overrides: Partial<Scheduler.DispatchRequest> = {},
): Scheduler.DispatchRequest => ({
  scope: SCOPE,
  text: "do the thing",
  members: [M1, M2],
  leader: "m1",
  environmentId: TEST_ENV,
  projectId: TEST_PROJECT,
  modelSelection: TEST_MODEL,
  branch: null,
  worktreePath: null,
  createdBy,
  creationSource,
  ...overrides,
});

test("B9 任务图、并行领取与验收", () => {
  const a = { id: "a", member: "1", deps: [], state: "queued" };
  const b = { ...a, id: "b", member: "2" };
  const c = { ...a, id: "c", deps: ["a", "b"] };
  expect(ready([a, b, c], 2)).toEqual(["a", "b"]);
  expect(ready([{ ...a, state: "accepted" }, { ...b, state: "accepted" }, c], 2)).toEqual(["c"]);
  expect(() => ready([{ ...a, deps: ["a"] }], 1)).toThrow("cycle");
});

test("B9 ready 拒绝重复、缺失与环", () => {
  const a = { id: "a", member: "1", deps: [], state: "queued" };
  expect(() => ready([a, { ...a }], 1)).toThrow("duplicate");
  expect(() => ready([{ ...a, deps: ["ghost"] }], 1)).toThrow("missing");
  const aCyc = { ...a, deps: ["b"] };
  const b = { id: "b", member: "2", deps: ["a"], state: "queued" };
  expect(() => ready([aCyc, b], 1)).toThrow("cycle");
});

test("B9 ready 繁忙成员跳过且同成员不重复选取", () => {
  const rows: Job[] = [
    { id: "a", member: "1", deps: [], state: "queued" },
    { id: "a2", member: "1", deps: [], state: "queued" },
    { id: "b", member: "2", deps: [], state: "running" },
    { id: "b2", member: "2", deps: [], state: "queued" },
    { id: "c", member: "3", deps: [], state: "queued" },
  ];
  // member 1 gets one slot (a), member 2 is busy (running), member 3 gets c.
  expect(ready(rows, 3)).toEqual(["a", "c"]);
});

test("B9 chooseWriteMode 隔离回退", () => {
  expect(Scheduler.chooseWriteMode(true, [{ path: "D:/P/x", write: true }])).toBe("direct");
  expect(Scheduler.chooseWriteMode(false, [{ path: "D:/P/x", write: true }])).toBe("isolated-copy");
  expect(Scheduler.chooseWriteMode(false, [{ path: "D:/P/x", write: false }])).toBe("direct");
  expect(FileLeaseStore.UNENFORCED_WRITE_MODES).toContain(
    Scheduler.chooseWriteMode(false, [{ path: "D:/P/x", write: true }]),
  );
});

test("B9 validateBreakdown 同房间成员与依赖校验", () => {
  const task = (overrides: Partial<TeamStore.NewTask> = {}): TeamStore.NewTask => ({
    id: "a",
    title: "A",
    member: "m1",
    deps: [],
    reviewer: "m1",
    files: [],
    ...overrides,
  });
  expect(
    Scheduler.validateBreakdown(
      [task(), task({ id: "b", member: "m2", deps: ["a"] })],
      ["m1", "m2"],
    ),
  ).toBeNull();
  expect(Scheduler.validateBreakdown([task(), task({ id: "a" })], ["m1", "m2"])).toBe("duplicate");
  expect(
    Scheduler.validateBreakdown([task(), task({ id: "b", deps: ["ghost"] })], ["m1", "m2"]),
  ).toBe("missing");
  expect(
    Scheduler.validateBreakdown(
      [task({ deps: ["b"] }), task({ id: "b", deps: ["a"] })],
      ["m1", "m2"],
    ),
  ).toBe("cycle");
  expect(Scheduler.validateBreakdown([task({ member: "ghost" })], ["m1", "m2"])).toBe("member");
  expect(Scheduler.validateBreakdown([task({ reviewer: "ghost" })], ["m1", "m2"])).toBe("reviewer");
});

test("B9 简单问题直投与手工拆解", () => {
  expect(Scheduler.isSimple("hi there?")).toBe(true);
  expect(Scheduler.isSimple("implement the whole thing")).toBe(false);
  expect(Scheduler.directDeliveryTarget(["a", "b"], "b")).toBe("b");
  expect(Scheduler.directDeliveryTarget(["a"], null)).toBe("a");
  expect(Scheduler.directDeliveryTarget(["a", "b"], null)).toBeNull();
  const manual = Scheduler.manualBreakdown("build x", ["a", "b"], "b");
  expect(manual.tasks.length).toBe(1);
  expect(manual.tasks[0]!.member).toBe("b");
  expect(manual.tasks[0]!.reviewer).toBeNull();
});

const sqlite = NodeSqliteClient.layer({ filename: ":memory:" });
// One shared in-memory connection backs TeamStore and FileLeaseStore (they share yc_task).
const persistenceLayer = Layer.provideMerge(
  Layer.merge(TeamStore.layer, FileLeaseStore.layer),
  sqlite,
);
// The same single connection also backs the real PolicyStore for policy-enforcement tests.
const policyPersistenceLayer = Layer.provideMerge(
  Layer.merge(TeamStore.layer, Layer.merge(FileLeaseStore.layer, PolicyStore.layer)),
  sqlite,
);

const provideStore = <A, E, R>(effect: Effect.Effect<A, E, R>) =>
  Effect.gen(function* () {
    yield* runMigrations();
    return yield* effect;
  }).pipe(Effect.provide(persistenceLayer));

const newTask = (overrides: Partial<TeamStore.NewTask> = {}): TeamStore.NewTask => ({
  id: "a",
  title: "A",
  member: "m1",
  deps: [],
  reviewer: "m1",
  files: [],
  ...overrides,
});

it.effect("B9 任务图持久化与 lease 命名空间隔离", () =>
  provideStore(
    Effect.gen(function* () {
      const store = yield* TeamStore.TeamStore;
      const sql = yield* SqlClient.SqlClient;
      const created = yield* store.createTasks(SCOPE, [
        newTask(),
        newTask({ id: "b", member: "m2" }),
      ]);
      assert.equal(created.length, 2);
      assert.equal(created[0]!.state, "queued");
      assert.equal(created[0]!.attempt, 1);
      assert.equal(created[0]!.revision, 0);
      // A lease row must never appear in readTasks.
      yield* sql`INSERT INTO yc_task (workspace, room, id, revision, body) VALUES (${SCOPE.workspace}, ${SCOPE.room}, 'lease:x', 0, '{"state":"active","claims":[]}')`;
      const read = yield* store.readTasks(SCOPE);
      assert.deepEqual(
        read.map((t) => t.id),
        ["a", "b"],
      );
    }),
  ),
);

it.effect("B9 条件 queued->claimed 与 revision 校验", () =>
  provideStore(
    Effect.gen(function* () {
      const store = yield* TeamStore.TeamStore;
      yield* store.createTasks(SCOPE, [newTask()]);
      const claimed = yield* store.claimTask(SCOPE, "a", 0);
      assert.isTrue(claimed !== null);
      if (claimed === null) return;
      assert.equal(claimed.state, "claimed");
      assert.equal(claimed.revision, 1);
      assert.equal(yield* store.claimTask(SCOPE, "a", claimed.revision), null);
      const stale = yield* Effect.exit(store.claimTask(SCOPE, "a", 0));
      assert.isTrue(Exit.isFailure(stale));
    }),
  ),
);

it.effect("B9 claimed->running 仅在真实开始且幂等", () =>
  provideStore(
    Effect.gen(function* () {
      const store = yield* TeamStore.TeamStore;
      yield* store.createTasks(SCOPE, [newTask()]);
      const claimed = (yield* store.claimTask(SCOPE, "a", 0))!;
      const running = yield* store.startTask(SCOPE, "a", claimed.revision);
      assert.equal(running.state, "running");
      assert.equal(running.revision, 2);
      const idempotent = yield* store.startTask(SCOPE, "a", running.revision);
      assert.equal(idempotent.state, "running");
      // cannot start straight from queued
      yield* store.createTasks(SCOPE, [newTask({ id: "b" })]);
      const refused = yield* Effect.exit(store.startTask(SCOPE, "b", 0));
      assert.isTrue(Exit.isFailure(refused));
    }),
  ),
);

it.effect("B9 finish running->review 且旧尝试迟到事件被忽略", () =>
  provideStore(
    Effect.gen(function* () {
      const store = yield* TeamStore.TeamStore;
      yield* store.createTasks(SCOPE, [newTask()]);
      const claimed = (yield* store.claimTask(SCOPE, "a", 0))!;
      const running = yield* store.startTask(SCOPE, "a", claimed.revision);
      const reviewed = yield* store.finishTask(SCOPE, "a", 1, running.revision, "artifact");
      assert.equal(reviewed.state, "review");
      assert.equal(reviewed.artifact, "artifact");
      // duplicate finish idempotent
      assert.equal(
        (yield* store.finishTask(SCOPE, "a", 1, reviewed.revision, "artifact")).state,
        "review",
      );
      // late event from an older attempt is ignored
      assert.equal((yield* store.finishTask(SCOPE, "a", 0, 999, "stale")).state, "review");
    }),
  ),
);

it.effect("B9 验收通过释放依赖并只生成一次汇总事件", () =>
  provideStore(
    Effect.gen(function* () {
      const store = yield* TeamStore.TeamStore;
      const sql = yield* SqlClient.SqlClient;
      yield* store.createTasks(SCOPE, [newTask(), newTask({ id: "b", member: "m2" })]);

      const aClaimed = (yield* store.claimTask(SCOPE, "a", 0))!;
      const aRunning = yield* store.startTask(SCOPE, "a", aClaimed.revision);
      const aReview = yield* store.finishTask(SCOPE, "a", 1, aRunning.revision, "a-artifact");
      const first = yield* store.reviewTask(SCOPE, "a", 1, aReview.revision, true, "");
      assert.equal(first.task.state, "accepted");
      assert.equal(first.summary, false);

      // duplicate review does not trigger twice
      const duplicate = yield* store.reviewTask(SCOPE, "a", 1, first.task.revision, true, "");
      assert.equal(duplicate.task.state, "accepted");
      assert.equal(duplicate.summary, false);

      const bClaimed = (yield* store.claimTask(SCOPE, "b", 0))!;
      const bRunning = yield* store.startTask(SCOPE, "b", bClaimed.revision);
      const bReview = yield* store.finishTask(SCOPE, "b", 1, bRunning.revision, "b-artifact");
      const last = yield* store.reviewTask(SCOPE, "b", 1, bReview.revision, true, "");
      assert.equal(last.summary, true);

      const events = yield* sql<{ readonly body: string }>`
        SELECT body FROM yc_event WHERE workspace = ${SCOPE.workspace} AND room = ${SCOPE.room} AND id = 'summary:b'`;
      assert.equal(events.length, 1);
      const body = JSON.parse(events[0]!.body) as {
        readonly type: string;
        readonly accepted: string[];
      };
      assert.equal(body.type, "summary");
      assert.deepEqual(body.accepted, ["a", "b"]);

      // replay is idempotent: no second summary row
      yield* store.reviewTask(SCOPE, "b", 1, last.task.revision, true, "");
      const again =
        yield* sql`SELECT id FROM yc_event WHERE workspace = ${SCOPE.workspace} AND room = ${SCOPE.room} AND id = 'summary:b'`;
      assert.equal(again.length, 1);
    }),
  ),
);

it.effect("B9 退回递增尝试并回到 queued，重复验收不重复触发", () =>
  provideStore(
    Effect.gen(function* () {
      const store = yield* TeamStore.TeamStore;
      yield* store.createTasks(SCOPE, [newTask()]);
      const claimed = (yield* store.claimTask(SCOPE, "a", 0))!;
      const running = yield* store.startTask(SCOPE, "a", claimed.revision);
      const reviewed = yield* store.finishTask(SCOPE, "a", 1, running.revision, "artifact");
      const rejected = yield* store.reviewTask(
        SCOPE,
        "a",
        1,
        reviewed.revision,
        false,
        "needs work",
      );
      assert.equal(rejected.task.state, "queued");
      assert.equal(rejected.task.attempt, 2);
      assert.equal(rejected.summary, false);

      const duplicate = yield* store.reviewTask(SCOPE, "a", 1, rejected.task.revision, true, "");
      assert.equal(duplicate.task.state, "queued");
      assert.equal(duplicate.task.attempt, 2);
      assert.equal(duplicate.summary, false);
    }),
  ),
);

it.effect("B9 失败只阻塞后继，独立分支仍可启动", () =>
  provideStore(
    Effect.gen(function* () {
      const store = yield* TeamStore.TeamStore;
      yield* store.createTasks(SCOPE, [
        newTask(),
        newTask({ id: "b", member: "m2", deps: ["a"] }),
        newTask({ id: "c", member: "m2" }),
      ]);
      const aClaimed = (yield* store.claimTask(SCOPE, "a", 0))!;
      const aRunning = yield* store.startTask(SCOPE, "a", aClaimed.revision);
      const failed = yield* store.failTask(SCOPE, "a", 1, aRunning.revision, "boom");
      assert.equal(failed.state, "failed");

      const rows = yield* store.readTasks(SCOPE);
      const readyIds = ready(
        rows.map((t) => ({ id: t.id, member: t.member, deps: t.deps, state: t.state })),
        10,
      );
      assert.deepEqual(readyIds, ["c"]);
    }),
  ),
);

it.effect("B9 claimTaskAndReserve 同事务落投递表、绑定与事件", () =>
  provideStore(
    Effect.gen(function* () {
      const store = yield* TeamStore.TeamStore;
      const sql = yield* SqlClient.SqlClient;
      yield* store.createTasks(SCOPE, [newTask()]);
      const result = yield* store.claimTaskAndReserve({
        scope: SCOPE,
        message: "task:a",
        text: "A",
        member: "m1",
        attempt: 1,
        thread: memberThreadId(SCOPE.workspace, SCOPE.room, "m1"),
        command: sendCommandId(SCOPE.workspace, SCOPE.room, "task:a", "m1", 1),
        projectId: TEST_PROJECT,
        modelSelection: TEST_MODEL,
        createdBy,
        creationSource,
        taskId: "a",
        taskRevision: 0,
      });
      assert.isTrue(result.task !== null);
      assert.equal(result.task!.state, "claimed");
      assert.equal(result.reserved, true);

      const delivery = yield* sql<{ readonly state: string }>`
        SELECT state FROM yc_delivery WHERE workspace = ${SCOPE.workspace} AND room = ${SCOPE.room} AND msg = 'task:a'`;
      assert.equal(delivery.length, 1);
      assert.equal(delivery[0]!.state, "pending");
      const binding =
        yield* sql`SELECT thread FROM yc_binding WHERE workspace = ${SCOPE.workspace} AND room = ${SCOPE.room} AND member = 'm1'`;
      assert.equal(binding.length, 1);
    }),
  ),
);

type BridgeOptions = {
  state?: { deliverCalls: number };
  onStart?: (member: string) => Promise<void>;
  status?: (member: string) => "sent" | "blocked";
  capture?: (request: ThreadBridge.DeliverRequest) => void;
};

const makeFakeBridge = (options: BridgeOptions = {}) => {
  const state = options.state ?? { deliverCalls: 0 };
  return {
    deliver: (request: ThreadBridge.DeliverRequest) =>
      Effect.gen(function* () {
        state.deliverCalls += 1;
        options.capture?.(request);
        if (options.onStart) yield* Effect.promise(() => options.onStart!(request.member));
        const status = options.status?.(request.member) ?? "sent";
        return {
          status,
          threadId: memberThreadId(request.workspace, request.room, request.member),
          commandId: sendCommandId(
            request.workspace,
            request.room,
            request.message,
            request.member,
            request.attempt,
          ),
          runId: status === "sent" ? RunId.make(`run:${request.member}`) : null,
        } satisfies ThreadBridge.DeliverResult;
      }),
  } as unknown as ThreadBridge.ThreadBridge["Service"];
};

const makeFakePolicy = (
  options: {
    verdict?: "run" | "ask" | "deny" | undefined;
    onEvaluate?: ((input: PolicyStore.EvaluationInput) => void) | undefined;
  } = {},
) =>
  ({
    evaluate: (input: PolicyStore.EvaluationInput) => {
      options.onEvaluate?.(input);
      return Effect.succeed({ verdict: options.verdict ?? "run", stopRequested: false });
    },
  }) as unknown as PolicyStore.PolicyStore["Service"];

type SchedulerEnv = {
  bridge?: BridgeOptions;
  verdict?: "run" | "ask" | "deny";
  planner?: Scheduler.PlannerBreakdown | null;
  policyOnEvaluate?: (input: PolicyStore.EvaluationInput) => void;
  runtime?: {
    wholeMachine?: number;
    perInstance?: (instance: string) => number;
    isolation?: boolean;
    capability?: (instance: string) => PolicyStore.ProviderCapability;
  };
};

const bridgeLayer = (env: SchedulerEnv) =>
  Layer.succeed(ThreadBridge.ThreadBridge, makeFakeBridge(env.bridge));

const plannerLayer = (env: SchedulerEnv) =>
  Layer.succeed(Scheduler.Planner, { plan: () => Effect.succeed(env.planner ?? null) });

const runtimeLayer = (env: SchedulerEnv) =>
  Layer.succeed(Scheduler.SchedulerRuntime, {
    wholeMachineSlots: () => Effect.succeed(env.runtime?.wholeMachine ?? 2),
    perInstanceSlots: (instance: string) =>
      Effect.succeed(env.runtime?.perInstance?.(instance) ?? 2),
    isolationEnforced: () => Effect.succeed(env.runtime?.isolation ?? true),
    providerCapability: (instance: string) =>
      Effect.succeed(
        env.runtime?.capability?.(instance) ?? {
          runtimeMode: false,
          toolAllowlist: false,
          resourceBounds: false,
        },
      ),
  });

const provideScheduler = (env: SchedulerEnv = {}) => {
  const schedulerLayer = Scheduler.layer.pipe(
    Layer.provideMerge(persistenceLayer),
    Layer.provide(bridgeLayer(env)),
    Layer.provide(
      Layer.succeed(
        PolicyStore.PolicyStore,
        makeFakePolicy({ verdict: env.verdict, onEvaluate: env.policyOnEvaluate }),
      ),
    ),
    Layer.provide(plannerLayer(env)),
    Layer.provide(runtimeLayer(env)),
  );
  return <A, E, R>(effect: Effect.Effect<A, E, R>) =>
    Effect.gen(function* () {
      yield* runMigrations();
      return yield* effect;
    }).pipe(Effect.provide(schedulerLayer));
};

const provideSchedulerRealPolicy = (env: SchedulerEnv = {}) => {
  const schedulerLayer = Scheduler.layer.pipe(
    Layer.provideMerge(policyPersistenceLayer),
    Layer.provide(bridgeLayer(env)),
    Layer.provide(plannerLayer(env)),
    Layer.provide(runtimeLayer(env)),
  );
  return <A, E, R>(effect: Effect.Effect<A, E, R>) =>
    Effect.gen(function* () {
      yield* runMigrations();
      return yield* effect;
    }).pipe(Effect.provide(schedulerLayer));
};

const twoTasks = (): Scheduler.PlannerBreakdown => ({
  tasks: [
    { id: "a", title: "A", member: "m1", deps: [], reviewer: "m1", files: [] },
    { id: "b", title: "B", member: "m2", deps: [], reviewer: "m1", files: [] },
  ],
});

function makeProbe() {
  const both = Promise.withResolvers<void>();
  const release = Promise.withResolvers<void>();
  const starts = new Map<string, number>();
  const spans = new Map<string, { start: number; end: number }>();
  let seq = 0;
  return {
    entered: both.promise,
    release: () => release.resolve(),
    spans,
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

it.effect("B9 并行证明：两名同源成员第二个启动早于第一个结束", () => {
  const probe = makeProbe();
  const provide = provideScheduler({
    planner: twoTasks(),
    bridge: { onStart: (member) => probe.start(member) },
    runtime: { wholeMachine: 2, perInstance: () => 2 },
  });
  return provide(
    Effect.gen(function* () {
      const scheduler = yield* Scheduler.Scheduler;
      const fiber = yield* Effect.forkChild(scheduler.dispatch(makeRequest()));
      // Both members entered the barrier before either could finish.
      yield* Effect.promise(() => probe.entered);
      probe.release();
      const result = yield* Fiber.join(fiber);
      assert.equal(result.kind, "graph");
      if (result.kind !== "graph") return;
      assert.equal(result.started.length, 2);

      const aSpan = probe.spans.get("m1");
      const bSpan = probe.spans.get("m2");
      assert.isTrue(aSpan !== undefined && bSpan !== undefined);
      assert.isTrue(aSpan!.start < bSpan!.end);
      assert.isTrue(bSpan!.start < aSpan!.end);
    }).pipe(Effect.ensuring(Effect.sync(() => probe.release()))),
  );
});

it.effect("B9 反序完成与重复验收", () =>
  provideScheduler({ planner: twoTasks() })(
    Effect.gen(function* () {
      const scheduler = yield* Scheduler.Scheduler;
      const store = yield* TeamStore.TeamStore;
      const result = yield* scheduler.dispatch(makeRequest());
      assert.equal(result.kind, "graph");
      if (result.kind !== "graph") return;
      assert.equal(result.started.length, 2);

      const tasks = yield* store.readTasks(SCOPE);
      const b = tasks.find((t) => t.id === "b")!;
      const a = tasks.find((t) => t.id === "a")!;

      // b completes before a (reverse order).
      const bReview = yield* scheduler.complete({
        scope: SCOPE,
        taskId: "b",
        attempt: b.attempt,
        revision: b.revision,
        artifact: "b",
      });
      assert.equal(bReview.state, "review");
      const aReview = yield* scheduler.complete({
        scope: SCOPE,
        taskId: "a",
        attempt: a.attempt,
        revision: a.revision,
        artifact: "a",
      });
      assert.equal(aReview.state, "review");

      const rA = yield* scheduler.review({
        scope: SCOPE,
        taskId: "a",
        attempt: 1,
        revision: aReview.revision,
        accepted: true,
        opinion: "",
      });
      assert.equal(rA.summary, false);
      const rB = yield* scheduler.review({
        scope: SCOPE,
        taskId: "b",
        attempt: 1,
        revision: bReview.revision,
        accepted: true,
        opinion: "",
      });
      assert.equal(rB.summary, true);
    }),
  ),
);

it.effect("B9 同成员串行：每批每个成员至多一个", () =>
  provideScheduler({
    planner: {
      tasks: [
        { id: "a", title: "A", member: "m1", deps: [], reviewer: "m1", files: [] },
        { id: "b", title: "B", member: "m1", deps: [], reviewer: "m1", files: [] },
      ],
    },
  })(
    Effect.gen(function* () {
      const scheduler = yield* Scheduler.Scheduler;
      const store = yield* TeamStore.TeamStore;
      const result = yield* scheduler.dispatch(makeRequest());
      assert.equal(result.kind, "graph");
      if (result.kind !== "graph") return;
      assert.equal(result.started.length, 1);

      const tasks = yield* store.readTasks(SCOPE);
      assert.equal(tasks.filter((t) => t.state === "running").length, 1);
      assert.equal(tasks.filter((t) => t.state === "queued").length, 1);

      const running = tasks.find((t) => t.state === "running")!;
      const review = yield* scheduler.complete({
        scope: SCOPE,
        taskId: running.id,
        attempt: running.attempt,
        revision: running.revision,
        artifact: "x",
      });
      yield* scheduler.review({
        scope: SCOPE,
        taskId: running.id,
        attempt: running.attempt,
        revision: review.revision,
        accepted: true,
        opinion: "",
      });
      const second = yield* scheduler.drain(makeRequest());
      assert.equal(second.started.length, 1);
    }),
  ),
);

it.effect("B9 额满等待：容量为一时逐批启动", () =>
  provideScheduler({ planner: twoTasks(), runtime: { wholeMachine: 1, perInstance: () => 2 } })(
    Effect.gen(function* () {
      const scheduler = yield* Scheduler.Scheduler;
      const store = yield* TeamStore.TeamStore;
      const result = yield* scheduler.dispatch(makeRequest());
      assert.equal(result.kind, "graph");
      if (result.kind !== "graph") return;
      assert.equal(result.started.length, 1);

      const tasks = yield* store.readTasks(SCOPE);
      const running = tasks.find((t) => t.state === "running")!;
      const review = yield* scheduler.complete({
        scope: SCOPE,
        taskId: running.id,
        attempt: running.attempt,
        revision: running.revision,
        artifact: "x",
      });
      yield* scheduler.review({
        scope: SCOPE,
        taskId: running.id,
        attempt: running.attempt,
        revision: review.revision,
        accepted: true,
        opinion: "",
      });
      const second = yield* scheduler.drain(makeRequest());
      assert.equal(second.started.length, 1);
    }),
  ),
);

it.effect("B9 失败分支独立，依赖失败的后继保持阻塞", () =>
  provideScheduler({
    planner: {
      tasks: [
        { id: "a", title: "A", member: "m1", deps: [], reviewer: "m1", files: [] },
        { id: "b", title: "B", member: "m2", deps: ["a"], reviewer: "m1", files: [] },
        { id: "c", title: "C", member: "m2", deps: [], reviewer: "m1", files: [] },
      ],
    },
  })(
    Effect.gen(function* () {
      const scheduler = yield* Scheduler.Scheduler;
      const store = yield* TeamStore.TeamStore;
      const result = yield* scheduler.dispatch(makeRequest());
      assert.equal(result.kind, "graph");
      if (result.kind !== "graph") return;
      assert.deepEqual(result.started.map((s) => s.task.id).toSorted(), ["a", "c"]);

      const tasks = yield* store.readTasks(SCOPE);
      const a = tasks.find((t) => t.id === "a")!;
      yield* scheduler.fail({
        scope: SCOPE,
        taskId: "a",
        attempt: a.attempt,
        revision: a.revision,
        error: "boom",
      });

      const after = yield* store.readTasks(SCOPE);
      assert.equal(after.find((t) => t.id === "a")!.state, "failed");
      assert.equal(after.find((t) => t.id === "b")!.state, "queued");
      assert.equal(after.find((t) => t.id === "c")!.state, "running");
    }),
  ),
);

it.effect("B9 权限 ask 停止领取，任务保持排队", () =>
  provideScheduler({ planner: twoTasks(), verdict: "ask" })(
    Effect.gen(function* () {
      const scheduler = yield* Scheduler.Scheduler;
      const store = yield* TeamStore.TeamStore;
      const result = yield* scheduler.dispatch(makeRequest());
      assert.equal(result.kind, "graph");
      if (result.kind !== "graph") return;
      assert.equal(result.started.length, 0);
      const tasks = yield* store.readTasks(SCOPE);
      assert.deepEqual(
        tasks.map((t) => t.state),
        ["queued", "queued"],
      );
    }),
  ),
);

it.effect("B9 权限 deny 停止领取，任务保持排队", () =>
  provideScheduler({ planner: twoTasks(), verdict: "deny" })(
    Effect.gen(function* () {
      const scheduler = yield* Scheduler.Scheduler;
      const store = yield* TeamStore.TeamStore;
      const result = yield* scheduler.dispatch(makeRequest());
      assert.equal(result.kind, "graph");
      if (result.kind !== "graph") return;
      assert.equal(result.started.length, 0);
      const tasks = yield* store.readTasks(SCOPE);
      assert.deepEqual(
        tasks.map((t) => t.state),
        ["queued", "queued"],
      );
    }),
  ),
);

it.effect("B9 文件租约冲突：同文件写者排队直至释放", () =>
  provideScheduler({
    planner: {
      tasks: [
        {
          id: "a",
          title: "A",
          member: "m1",
          deps: [],
          reviewer: "m1",
          files: [{ path: "D:/P/x", write: true }],
        },
        {
          id: "b",
          title: "B",
          member: "m2",
          deps: [],
          reviewer: "m1",
          files: [{ path: "D:/P/x", write: true }],
        },
      ],
    },
  })(
    Effect.gen(function* () {
      const scheduler = yield* Scheduler.Scheduler;
      const store = yield* TeamStore.TeamStore;
      const result = yield* scheduler.dispatch(makeRequest());
      assert.equal(result.kind, "graph");
      if (result.kind !== "graph") return;
      assert.equal(result.started.length, 1);

      const tasks = yield* store.readTasks(SCOPE);
      const running = tasks.find((t) => t.state === "running")!;
      const review = yield* scheduler.complete({
        scope: SCOPE,
        taskId: running.id,
        attempt: running.attempt,
        revision: running.revision,
        artifact: "x",
      });
      yield* scheduler.review({
        scope: SCOPE,
        taskId: running.id,
        attempt: running.attempt,
        revision: review.revision,
        accepted: true,
        opinion: "",
      });
      const second = yield* scheduler.drain(makeRequest());
      assert.equal(second.started.length, 1);
    }),
  ),
);

it.effect("B9 仅实际启动才显示 running，投递被阻塞保持 claimed", () =>
  provideScheduler({ planner: twoTasks(), bridge: { status: () => "blocked" } })(
    Effect.gen(function* () {
      const scheduler = yield* Scheduler.Scheduler;
      const store = yield* TeamStore.TeamStore;
      const result = yield* scheduler.dispatch(makeRequest());
      assert.equal(result.kind, "graph");
      if (result.kind !== "graph") return;
      assert.equal(result.started.length, 0);
      const tasks = yield* store.readTasks(SCOPE);
      assert.deepEqual(
        tasks.map((t) => t.state),
        ["claimed", "claimed"],
      );
    }),
  ),
);

const writeTaskBreakdown = (): Scheduler.PlannerBreakdown => ({
  tasks: [
    {
      id: "a",
      title: "A",
      member: "m1",
      deps: [],
      reviewer: "m1",
      files: [{ path: "D:/P/x", write: true }],
    },
  ],
});

const acceptTask = (store: TeamStore.TeamStore["Service"], id: string) =>
  Effect.gen(function* () {
    const task = (yield* store.readTasks(SCOPE)).find((t) => t.id === id)!;
    const claimed = (yield* store.claimTask(SCOPE, id, task.revision))!;
    const running = yield* store.startTask(SCOPE, id, claimed.revision);
    const reviewed = yield* store.finishTask(SCOPE, id, task.attempt, running.revision, "artifact");
    return yield* store.reviewTask(SCOPE, id, task.attempt, reviewed.revision, true, "");
  });

it.effect("B9 剩余容量：额满不再领取，完成后释放一个槽", () =>
  provideScheduler({
    planner: {
      tasks: [
        { id: "a", title: "A", member: "m1", deps: [], reviewer: "m1", files: [] },
        { id: "b", title: "B", member: "m2", deps: [], reviewer: "m1", files: [] },
        { id: "c", title: "C", member: "m1", deps: [], reviewer: "m1", files: [] },
      ],
    },
    runtime: { wholeMachine: 2, perInstance: () => 2 },
  })(
    Effect.gen(function* () {
      const scheduler = yield* Scheduler.Scheduler;
      const store = yield* TeamStore.TeamStore;
      const first = yield* scheduler.dispatch(makeRequest());
      assert.equal(first.kind, "graph");
      if (first.kind !== "graph") return;
      assert.deepEqual(first.started.map((s) => s.task.id).toSorted(), ["a", "b"]);

      const again = yield* scheduler.drain(makeRequest());
      assert.equal(again.started.length, 0);

      const tasks = yield* store.readTasks(SCOPE);
      const a = tasks.find((t) => t.id === "a")!;
      const aReview = yield* scheduler.complete({
        scope: SCOPE,
        taskId: "a",
        attempt: a.attempt,
        revision: a.revision,
        artifact: "x",
      });
      yield* scheduler.review({
        scope: SCOPE,
        taskId: "a",
        attempt: a.attempt,
        revision: aReview.revision,
        accepted: true,
        opinion: "",
      });
      const third = yield* scheduler.drain(makeRequest());
      assert.deepEqual(
        third.started.map((s) => s.task.id),
        ["c"],
      );
    }),
  ),
);

it.effect("B9 隔离未强制时写任务无隔离目标不投递", () => {
  const state = { deliverCalls: 0 };
  const provide = provideScheduler({
    bridge: { state },
    planner: writeTaskBreakdown(),
    runtime: { isolation: false },
  });
  return provide(
    Effect.gen(function* () {
      const scheduler = yield* Scheduler.Scheduler;
      const store = yield* TeamStore.TeamStore;
      const result = yield* scheduler.dispatch(makeRequest({ worktreePath: null }));
      assert.equal(result.kind, "graph");
      if (result.kind !== "graph") return;
      assert.equal(result.started.length, 0);
      assert.equal(state.deliverCalls, 0);
      assert.deepEqual(result.blocked, [{ id: "a", reason: "awaiting-isolation" }]);
      const tasks = yield* store.readTasks(SCOPE);
      assert.equal(tasks[0]!.state, "queued");
    }),
  );
});

it.effect("B9 隔离未强制时写任务仅在隔离目标上投递", () => {
  const state = { deliverCalls: 0 };
  let captured: ThreadBridge.DeliverRequest | undefined;
  const provide = provideScheduler({
    bridge: { state, capture: (request) => (captured = request) },
    planner: writeTaskBreakdown(),
    runtime: { isolation: false },
  });
  return provide(
    Effect.gen(function* () {
      const scheduler = yield* Scheduler.Scheduler;
      const result = yield* scheduler.dispatch(makeRequest({ worktreePath: "D:/worktrees/ws-a" }));
      assert.equal(result.kind, "graph");
      if (result.kind !== "graph") return;
      assert.equal(result.started.length, 1);
      assert.equal(state.deliverCalls, 1);
      assert.equal(captured!.worktreePath, "D:/worktrees/ws-a");
    }),
  );
});

it.effect("B9 隔离未强制时只读任务允许直投", () => {
  const state = { deliverCalls: 0 };
  const provide = provideScheduler({
    bridge: { state },
    planner: {
      tasks: [
        {
          id: "a",
          title: "A",
          member: "m1",
          deps: [],
          reviewer: "m1",
          files: [{ path: "D:/P/x", write: false }],
        },
      ],
    },
    runtime: { isolation: false },
  });
  return provide(
    Effect.gen(function* () {
      const scheduler = yield* Scheduler.Scheduler;
      const result = yield* scheduler.dispatch(makeRequest({ worktreePath: null }));
      assert.equal(result.kind, "graph");
      if (result.kind !== "graph") return;
      assert.equal(result.started.length, 1);
      assert.equal(state.deliverCalls, 1);
    }),
  );
});

it.effect("B9 租约仅在真实 fail 转换时释放", () =>
  provideScheduler({ planner: writeTaskBreakdown() })(
    Effect.gen(function* () {
      const scheduler = yield* Scheduler.Scheduler;
      const store = yield* TeamStore.TeamStore;
      const leases = yield* FileLeaseStore.FileLeaseStore;
      const leaseKey = { workspace: SCOPE.workspace, room: SCOPE.room, taskId: "a" };

      yield* scheduler.dispatch(makeRequest());
      assert.equal((yield* leases.check(leaseKey))!.state, "active");

      const running = (yield* store.readTasks(SCOPE))[0]!;
      yield* scheduler.fail({
        scope: SCOPE,
        taskId: "a",
        attempt: running.attempt + 5,
        revision: running.revision,
        error: "stale",
      });
      assert.equal((yield* leases.check(leaseKey))!.state, "active");
      assert.equal((yield* store.readTasks(SCOPE))[0]!.state, "running");

      yield* scheduler.fail({
        scope: SCOPE,
        taskId: "a",
        attempt: running.attempt,
        revision: running.revision,
        error: "boom",
      });
      assert.equal((yield* leases.check(leaseKey))!.state, "released");
    }),
  ),
);

it.effect("B9 租约仅在真实 review 转换时释放，重复验收不释放", () =>
  provideScheduler({ planner: writeTaskBreakdown() })(
    Effect.gen(function* () {
      const scheduler = yield* Scheduler.Scheduler;
      const store = yield* TeamStore.TeamStore;
      const leases = yield* FileLeaseStore.FileLeaseStore;
      const leaseKey = { workspace: SCOPE.workspace, room: SCOPE.room, taskId: "a" };

      yield* scheduler.dispatch(makeRequest());
      const running = (yield* store.readTasks(SCOPE))[0]!;
      const review = yield* scheduler.complete({
        scope: SCOPE,
        taskId: "a",
        attempt: running.attempt,
        revision: running.revision,
        artifact: "x",
      });
      assert.equal(review.state, "review");

      yield* scheduler.review({
        scope: SCOPE,
        taskId: "a",
        attempt: running.attempt - 1,
        revision: review.revision,
        accepted: false,
        opinion: "",
      });
      assert.equal((yield* leases.check(leaseKey))!.state, "active");

      const accepted = yield* scheduler.review({
        scope: SCOPE,
        taskId: "a",
        attempt: running.attempt,
        revision: review.revision,
        accepted: true,
        opinion: "",
      });
      assert.equal(accepted.changed, true);
      assert.equal((yield* leases.check(leaseKey))!.state, "released");

      const duplicate = yield* scheduler.review({
        scope: SCOPE,
        taskId: "a",
        attempt: running.attempt,
        revision: accepted.task.revision,
        accepted: true,
        opinion: "",
      });
      assert.equal(duplicate.changed, false);
    }),
  ),
);

it.effect("B9 两波任务的汇总事件互不冲突", () =>
  provideStore(
    Effect.gen(function* () {
      const store = yield* TeamStore.TeamStore;
      const sql = yield* SqlClient.SqlClient;
      yield* store.createTasks(SCOPE, [newTask(), newTask({ id: "b", member: "m2" })]);
      yield* acceptTask(store, "a");
      const first = yield* acceptTask(store, "b");
      assert.equal(first.summary, true);

      yield* store.createTasks(SCOPE, [newTask({ id: "c", member: "m2" })]);
      const second = yield* acceptTask(store, "c");
      assert.equal(second.summary, true);

      const summaries = yield* sql<{ readonly id: string }>`
        SELECT id FROM yc_event WHERE workspace = ${SCOPE.workspace} AND room = ${SCOPE.room} AND id LIKE 'summary:%' ORDER BY id`;
      assert.deepEqual(
        summaries.map((r) => r.id),
        ["summary:b", "summary:c"],
      );
    }),
  ),
);

it.effect("B9 提供者能力经 SchedulerRuntime 传入且缺省失败关闭", () => {
  const seen: PolicyStore.ProviderCapability[] = [];
  const provide = provideScheduler({
    planner: writeTaskBreakdown(),
    policyOnEvaluate: (input) => seen.push(input.provider),
  });
  return provide(
    Effect.gen(function* () {
      const scheduler = yield* Scheduler.Scheduler;
      yield* scheduler.dispatch(makeRequest());
      assert.deepEqual(seen, [{ runtimeMode: false, toolAllowlist: false, resourceBounds: false }]);
    }),
  );
});

it.effect("B9 提供者能力配置后传入策略", () => {
  const seen: PolicyStore.ProviderCapability[] = [];
  const provide = provideScheduler({
    planner: writeTaskBreakdown(),
    policyOnEvaluate: (input) => seen.push(input.provider),
    runtime: {
      capability: () => ({ runtimeMode: true, toolAllowlist: true, resourceBounds: true }),
    },
  });
  return provide(
    Effect.gen(function* () {
      const scheduler = yield* Scheduler.Scheduler;
      yield* scheduler.dispatch(makeRequest());
      assert.deepEqual(seen, [{ runtimeMode: true, toolAllowlist: true, resourceBounds: true }]);
    }),
  );
});

it.effect("B9 提供者能力缺省失败关闭，受限制写入被拒", () =>
  provideSchedulerRealPolicy({ planner: writeTaskBreakdown() })(
    Effect.gen(function* () {
      const policy = yield* PolicyStore.PolicyStore;
      const scheduler = yield* Scheduler.Scheduler;
      const store = yield* TeamStore.TeamStore;
      yield* policy.setPolicy({
        actor: { kind: "user", auth: "u" },
        workspace: SCOPE.workspace,
        mode: "B",
        level: 1,
        restrictions: { runtimeMode: null, tools: ["bash"], resourceBounds: null },
      });
      const result = yield* scheduler.dispatch(makeRequest());
      assert.equal(result.kind, "graph");
      if (result.kind !== "graph") return;
      assert.equal(result.started.length, 0);
      assert.deepEqual(result.blocked, [{ id: "a", reason: "denied" }]);
      assert.equal((yield* store.readTasks(SCOPE))[0]!.state, "queued");
    }),
  ),
);

it.effect("B9 提供者能力配置后受限制写入放行", () =>
  provideSchedulerRealPolicy({
    planner: writeTaskBreakdown(),
    runtime: {
      capability: () => ({ runtimeMode: true, toolAllowlist: true, resourceBounds: true }),
    },
  })(
    Effect.gen(function* () {
      const policy = yield* PolicyStore.PolicyStore;
      const scheduler = yield* Scheduler.Scheduler;
      yield* policy.setPolicy({
        actor: { kind: "user", auth: "u" },
        workspace: SCOPE.workspace,
        mode: "B",
        level: 1,
        restrictions: { runtimeMode: null, tools: ["bash"], resourceBounds: null },
      });
      const result = yield* scheduler.dispatch(makeRequest());
      assert.equal(result.kind, "graph");
      if (result.kind !== "graph") return;
      assert.equal(result.started.length, 1);
    }),
  ),
);
