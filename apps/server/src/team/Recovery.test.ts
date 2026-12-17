import { assert, it } from "@effect/vitest";
import {
  EnvironmentId,
  ProjectId,
  ProviderInstanceId,
  RunId,
  type ModelSelection,
  type OrchestrationV2Actor,
  type OrchestrationV2CreationSource,
} from "@t3tools/contracts";
import * as NodeSqliteClient from "@t3tools/shared/nodeSqliteClient";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Result from "effect/Result";
import * as Schema from "effect/Schema";
import * as SqlClient from "effect/sql/SqlClient";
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
import { createThreadCommandId, memberThreadId, sendCommandId, workspaceKey } from "./Delivery.ts";
import * as FileLeaseStore from "./FileLeaseStore.ts";
import * as PolicyStore from "./PolicyStore.ts";
import * as Recovery from "./Recovery.ts";
import * as TeamStore from "./TeamStore.ts";
import * as ThreadBridge from "./ThreadBridge.ts";

const TEST_ENV = EnvironmentId.make("env:test");
const TEST_PROJECT = ProjectId.make("project:test");
const TEST_WORKSPACE = workspaceKey(TEST_ENV, TEST_PROJECT);
const TEST_MODEL: ModelSelection = {
  instanceId: ProviderInstanceId.make("test"),
  model: "test-model",
};
const createdBy: OrchestrationV2Actor = "agent";
const creationSource: OrchestrationV2CreationSource = "server";
const SCOPE: TeamStore.TeamScope = { workspace: TEST_WORKSPACE, room: "r" };

const recoveryScope = (): Recovery.RecoveryScope => ({
  scope: SCOPE,
  environmentId: TEST_ENV,
  projectId: TEST_PROJECT,
});

test("B11 停止、改派和重启对账", () => {
  expect(Recovery.reconcile("stopping", true)).toBe("active");
  expect(Recovery.reconcile("missing", true)).toBe("uncertain");
  expect(Recovery.reconcile("neverSent", false)).toBe("dispatch");
  expect(Recovery.reconcile("cancelled", true)).toBe("terminal");
});

test("B11 真实提供方/运行状态映射到对账词汇", () => {
  for (const status of ["preparing", "starting", "running", "waiting", "queued", "claimed"]) {
    expect(Recovery.reconcile(status, true)).toBe("active");
  }
  for (const status of ["completed", "failed", "cancelled", "interrupted", "rolled_back"]) {
    expect(Recovery.reconcile(status, true)).toBe("terminal");
  }
  expect(Recovery.reconcile("pending", false)).toBe("dispatch");
  expect(Recovery.reconcile("neverSent", false)).toBe("dispatch");
  expect(Recovery.reconcile("pending", true)).toBe("uncertain");
  expect(Recovery.reconcile("neverSent", true)).toBe("uncertain");
  expect(Recovery.reconcile("uncertain", true)).toBe("uncertain");
  expect(Recovery.reconcile("sent", true)).toBe("active");
});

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
  readonly interruptCalls: ThreadManagementInterruptInput[];
  interruptMode: "requested" | "terminal" | "none";
  interruptError: unknown | null;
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
  interruptCalls: [],
  interruptMode: "requested",
  interruptError: null,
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
    }) =>
      Effect.gen(function* () {
        state.sendCalls += 1;
        if (state.sendError !== null) return yield* Effect.fail(state.sendError);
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
    getThreadRecords: (
      threadId: string,
      fields: ReadonlyArray<string>,
      _filter?: { readonly runForMessageId?: string },
    ) =>
      Effect.gen(function* () {
        const thread = state.threads.get(threadId);
        if (thread === undefined) return yield* new FakeThreadNotFound({ threadId });
        const runs = fields.includes("runs")
          ? [...state.threadByRun.entries()]
              .filter(([, tid]) => tid === threadId)
              .map(([runId]) => state.runs.get(runId)!)
          : [];
        return { thread, runs } as unknown;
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

type FakePolicyOptions = {
  verdict?: "run" | "ask" | "deny";
  onEvaluate?: (input: PolicyStore.EvaluationInput) => void;
};

const makeFakePolicy = (options: FakePolicyOptions = {}) =>
  ({
    evaluate: (input: PolicyStore.EvaluationInput) => {
      options.onEvaluate?.(input);
      return Effect.succeed({ verdict: options.verdict ?? "run", stopRequested: false });
    },
  }) as unknown as PolicyStore.PolicyStore["Service"];

const sqlite = NodeSqliteClient.layer({ filename: ":memory:" });

const makeProvide = (state: FakeState, options: FakePolicyOptions = {}) => {
  const persistence = Layer.provideMerge(
    Layer.merge(TeamStore.layer, FileLeaseStore.layer),
    sqlite,
  );
  const bridge = ThreadBridge.layer.pipe(
    Layer.provideMerge(persistence),
    Layer.provide(Layer.succeed(ThreadManagementService, makeFakeTm(state))),
    Layer.provide(Layer.succeed(ServerEnvironmentIdentity, makeFakeIdentity(TEST_ENV))),
    Layer.provide(Layer.succeed(ProjectStoreV2, makeFakeProjectStore(new Set([TEST_PROJECT])))),
  );
  const recovery = Recovery.layer.pipe(
    Layer.provideMerge(bridge),
    Layer.provide(Layer.succeed(PolicyStore.PolicyStore, makeFakePolicy(options))),
  );
  return <A, E, R>(effect: Effect.Effect<A, E, R>) =>
    Effect.gen(function* () {
      yield* runMigrations();
      return yield* effect;
    }).pipe(Effect.provide(recovery));
};

const newTask = (overrides: Partial<TeamStore.NewTask> = {}): TeamStore.NewTask => ({
  id: "a",
  title: "A",
  member: "m1",
  deps: [],
  reviewer: "m1",
  files: [],
  ...overrides,
});

const writeTask = (overrides: Partial<TeamStore.NewTask> = {}): TeamStore.NewTask => ({
  id: "a",
  title: "A",
  member: "m1",
  deps: [],
  reviewer: "m1",
  files: [{ path: "D:/P/x", write: true }],
  ...overrides,
});

/** Persists a task, claims + starts it, marks its delivery sent, and acquires a lease. */
const setupRunningTask = (
  store: TeamStore.TeamStore["Service"],
  leases: FileLeaseStore.FileLeaseStore["Service"],
  scope: TeamStore.TeamScope,
  task: TeamStore.NewTask,
) =>
  Effect.gen(function* () {
    yield* store.createTasks(scope, [task]);
    const message = `task:${task.id}`;
    const claimed = yield* store.claimTaskAndReserve({
      scope,
      message,
      text: task.title,
      member: task.member,
      attempt: 1,
      thread: memberThreadId(scope.workspace, scope.room, task.member),
      command: sendCommandId(scope.workspace, scope.room, message, task.member, 1),
      projectId: TEST_PROJECT,
      modelSelection: TEST_MODEL,
      createdBy,
      creationSource,
      taskId: task.id,
      taskRevision: 0,
    });
    const running = yield* store.startTask(scope, task.id, claimed.task!.revision);
    yield* store.record(
      {
        workspace: scope.workspace,
        room: scope.room,
        message,
        member: task.member,
        attempt: 1,
        revision: 0,
      },
      `run:${task.id}`,
      "sent",
    );
    yield* leases.acquire(
      { workspace: scope.workspace, room: scope.room, taskId: task.id },
      task.files,
    );
    return running;
  });

it.effect("B11 暂停关闭领取并对每个已启动任务用真实 ID 中断", () => {
  const state = makeFakeState();
  const provide = makeProvide(state);
  return provide(
    Effect.gen(function* () {
      const store = yield* TeamStore.TeamStore;
      const leases = yield* FileLeaseStore.FileLeaseStore;
      const recovery = yield* Recovery.Recovery;
      yield* setupRunningTask(store, leases, SCOPE, newTask({ id: "a", member: "m1" }));
      yield* setupRunningTask(store, leases, SCOPE, newTask({ id: "b", member: "m2" }));
      yield* store.createTasks(SCOPE, [newTask({ id: "c", member: "m1" })]);

      const result = yield* recovery.pause(recoveryScope());
      assert.equal(result.closed, true);
      assert.equal(result.tasks.length, 2);
      assert.deepEqual(result.tasks.map((t) => t.kind).toSorted(), ["stopping", "stopping"]);

      assert.equal(state.interruptCalls.length, 2);
      const aInterrupt = state.interruptCalls.find(
        (c) => c.commandId === ThreadBridge.interruptCommandId(TEST_WORKSPACE, "r", "a", "m1", 1),
      );
      assert.isTrue(aInterrupt !== undefined);
      assert.equal(aInterrupt!.projectId, TEST_PROJECT);
      assert.equal(aInterrupt!.threadId, memberThreadId(TEST_WORKSPACE, "r", "m1"));
      assert.equal(aInterrupt!.runId, RunId.make("run:a"));

      assert.equal(yield* store.isPaused(SCOPE), true);
      assert.equal(yield* store.claimTask(SCOPE, "c", 0), null);
    }),
  );
});

it.effect("B11 停止保持 stopping 且未确认终态不释放租约", () => {
  const state = makeFakeState();
  const provide = makeProvide(state);
  return provide(
    Effect.gen(function* () {
      const store = yield* TeamStore.TeamStore;
      const leases = yield* FileLeaseStore.FileLeaseStore;
      const recovery = yield* Recovery.Recovery;
      const leaseKey = { workspace: SCOPE.workspace, room: SCOPE.room, taskId: "a" };
      yield* setupRunningTask(store, leases, SCOPE, writeTask());

      const paused = yield* recovery.pause(recoveryScope());
      assert.equal(paused.tasks[0]!.kind, "stopping");
      assert.equal((yield* store.readTask(SCOPE, "a")).state, "stopping");
      assert.equal((yield* leases.check(leaseKey))!.state, "active");
    }),
  );
});

it.effect("B11 确认终态才释放租约", () => {
  const state = makeFakeState();
  state.interruptMode = "terminal";
  const provide = makeProvide(state);
  return provide(
    Effect.gen(function* () {
      const store = yield* TeamStore.TeamStore;
      const leases = yield* FileLeaseStore.FileLeaseStore;
      const recovery = yield* Recovery.Recovery;
      const leaseKey = { workspace: SCOPE.workspace, room: SCOPE.room, taskId: "a" };
      yield* setupRunningTask(store, leases, SCOPE, writeTask());

      const terminal = yield* recovery.pause(recoveryScope());
      assert.equal(terminal.tasks[0]!.kind, "terminal");
      assert.equal((yield* store.readTask(SCOPE, "a")).state, "failed");
      assert.equal((yield* leases.check(leaseKey))!.state, "released");
    }),
  );
});

it.effect("B11 重复暂停与重复取消幂等", () => {
  const state = makeFakeState();
  const provide = makeProvide(state);
  return provide(
    Effect.gen(function* () {
      const store = yield* TeamStore.TeamStore;
      const leases = yield* FileLeaseStore.FileLeaseStore;
      const recovery = yield* Recovery.Recovery;
      yield* setupRunningTask(store, leases, SCOPE, newTask());

      const first = yield* recovery.pause(recoveryScope());
      assert.equal(first.closed, true);
      const interruptCount = state.interruptCalls.length;

      const second = yield* recovery.pause(recoveryScope());
      assert.equal(second.closed, false);
      assert.equal(state.interruptCalls.length, interruptCount);

      const cancelled = yield* recovery.cancel({ ...recoveryScope(), taskId: "a" });
      assert.equal(cancelled.kind, "stopping");
      assert.equal(state.interruptCalls.length, interruptCount);
    }),
  );
});

it.effect("B11 取消排队任务落库为 stopped 且不发送中断", () => {
  const state = makeFakeState();
  const provide = makeProvide(state);
  return provide(
    Effect.gen(function* () {
      const store = yield* TeamStore.TeamStore;
      const recovery = yield* Recovery.Recovery;
      yield* store.createTasks(SCOPE, [newTask()]);

      const cancelled = yield* recovery.cancel({ ...recoveryScope(), taskId: "a" });
      assert.equal(cancelled.kind, "terminal");
      const stopped = yield* store.readTask(SCOPE, "a");
      assert.equal(stopped.state, "failed");
      assert.equal(stopped.error, "stopped");
      assert.equal(state.interruptCalls.length, 0);
    }),
  );
});

it.effect("B11 中断失败无暂停能力时如实报告仍在运行", () => {
  const state = makeFakeState();
  state.interruptError = new Error("provider cannot interrupt");
  const provide = makeProvide(state);
  return provide(
    Effect.gen(function* () {
      const store = yield* TeamStore.TeamStore;
      const leases = yield* FileLeaseStore.FileLeaseStore;
      const recovery = yield* Recovery.Recovery;
      yield* setupRunningTask(store, leases, SCOPE, writeTask());

      const result = yield* recovery.pause(recoveryScope());
      assert.equal(result.tasks[0]!.kind, "still-running");
      assert.equal((yield* store.readTask(SCOPE, "a")).state, "running");
      assert.equal(
        (yield* leases.check({ workspace: SCOPE.workspace, room: SCOPE.room, taskId: "a" }))!.state,
        "active",
      );
    }),
  );
});

it.effect("B11 归属校验失败不被吞为 still-running", () => {
  const state = makeFakeState();
  const provide = makeProvide(state);
  return provide(
    Effect.gen(function* () {
      const store = yield* TeamStore.TeamStore;
      const leases = yield* FileLeaseStore.FileLeaseStore;
      const recovery = yield* Recovery.Recovery;
      yield* setupRunningTask(store, leases, SCOPE, newTask());

      const result = yield* recovery
        .pause({ ...recoveryScope(), projectId: ProjectId.make("project:other") })
        .pipe(Effect.result);
      assert.isTrue(Result.isFailure(result));
      if (Result.isFailure(result)) {
        assert.equal(result.failure._tag, "ThreadBridgeOwnershipError");
      }
    }),
  );
});

it.effect("B11 改派版本不匹配被拒绝", () => {
  const state = makeFakeState();
  const provide = makeProvide(state);
  return provide(
    Effect.gen(function* () {
      const store = yield* TeamStore.TeamStore;
      const recovery = yield* Recovery.Recovery;
      yield* store.createTasks(SCOPE, [newTask()]);

      const result = yield* recovery
        .reassign({ ...recoveryScope(), taskId: "a", revision: 99, member: "m2" })
        .pipe(Effect.result);
      assert.isTrue(Result.isFailure(result));
      if (Result.isFailure(result)) {
        assert.equal(result.failure._tag, "TeamStoreTaskRevisionConflictError");
      }
    }),
  );
});

it.effect("B11 旧写者未停止时改派被拒绝", () => {
  const state = makeFakeState();
  const provide = makeProvide(state);
  return provide(
    Effect.gen(function* () {
      const store = yield* TeamStore.TeamStore;
      const leases = yield* FileLeaseStore.FileLeaseStore;
      const recovery = yield* Recovery.Recovery;
      const running = yield* setupRunningTask(store, leases, SCOPE, newTask());

      const result = yield* recovery
        .reassign({ ...recoveryScope(), taskId: "a", revision: running.revision, member: "m2" })
        .pipe(Effect.result);
      assert.isTrue(Result.isFailure(result));
      if (Result.isFailure(result)) {
        assert.equal(result.failure._tag, "RecoveryReassignNotStoppedError");
      }
    }),
  );
});

it.effect("B11 改派保留历史且旧尝试迟到完成被忽略", () => {
  const state = makeFakeState();
  const provide = makeProvide(state);
  return provide(
    Effect.gen(function* () {
      const store = yield* TeamStore.TeamStore;
      const leases = yield* FileLeaseStore.FileLeaseStore;
      const sql = yield* SqlClient.SqlClient;
      const recovery = yield* Recovery.Recovery;
      const running = yield* setupRunningTask(store, leases, SCOPE, newTask());

      yield* store.failTask(SCOPE, "a", running.attempt, running.revision, "boom");
      const reassigned = yield* recovery.reassign({
        ...recoveryScope(),
        taskId: "a",
        revision: running.revision + 1,
        member: "m2",
      });
      assert.equal(reassigned.member, "m2");
      assert.equal(reassigned.attempt, 2);
      assert.equal(reassigned.state, "queued");

      const archive = yield* sql<{ readonly body: string }>`
        SELECT body FROM yc_event WHERE workspace = ${SCOPE.workspace} AND room = ${SCOPE.room} AND id = 'assign:a:2'`;
      assert.equal(archive.length, 1);

      const late = yield* store.finishTask(SCOPE, "a", 1, 999, "stale");
      assert.equal(late.state, "queued");
      assert.equal(late.attempt, 2);
      assert.equal(late.member, "m2");
    }),
  );
});

it.effect("B11 恢复前重新授权，拒绝则不重新开启", () => {
  const state = makeFakeState();
  const provide = makeProvide(state, { verdict: "deny" });
  return provide(
    Effect.gen(function* () {
      const store = yield* TeamStore.TeamStore;
      const recovery = yield* Recovery.Recovery;
      yield* store.createTasks(SCOPE, [newTask()]);
      yield* recovery.pause(recoveryScope());

      const result = yield* recovery.resume(recoveryScope());
      assert.equal(result.reopened, false);
      assert.deepEqual(result.denied, ["a"]);
      assert.equal(yield* store.isPaused(SCOPE), true);
    }),
  );
});

it.effect("B11 恢复重新授权通过后重新开启领取", () => {
  const state = makeFakeState();
  const evaluations: PolicyStore.EvaluationInput[] = [];
  const provide = makeProvide(state, {
    verdict: "run",
    onEvaluate: (input) => evaluations.push(input),
  });
  return provide(
    Effect.gen(function* () {
      const store = yield* TeamStore.TeamStore;
      const recovery = yield* Recovery.Recovery;
      yield* store.createTasks(SCOPE, [newTask()]);
      yield* recovery.pause(recoveryScope());

      const result = yield* recovery.resume(recoveryScope());
      assert.equal(result.reopened, true);
      assert.equal(yield* store.isPaused(SCOPE), false);
      assert.equal(evaluations.length, 1);
      assert.equal(evaluations[0]!.taskId, "a");
    }),
  );
});

it.effect("B11 从未派发且无收据的投递安全重发", () => {
  const state = makeFakeState();
  const provide = makeProvide(state);
  return provide(
    Effect.gen(function* () {
      const store = yield* TeamStore.TeamStore;
      const recovery = yield* Recovery.Recovery;
      yield* store.reserve({
        scope: SCOPE,
        message: "msg-1",
        text: "hello",
        member: "m1",
        attempt: 1,
        thread: memberThreadId(TEST_WORKSPACE, "r", "m1"),
        command: sendCommandId(TEST_WORKSPACE, "r", "msg-1", "m1", 1),
        projectId: TEST_PROJECT,
        modelSelection: TEST_MODEL,
        createdBy,
        creationSource,
      });

      const result = yield* recovery.recover(recoveryScope());
      assert.equal(result.dispatched, 1);
      assert.equal(state.sendCalls, 1);

      const key: TeamStore.Attempt = {
        workspace: SCOPE.workspace,
        room: SCOPE.room,
        message: "msg-1",
        member: "m1",
        attempt: 1,
        revision: 0,
      };
      assert.equal((yield* store.deliveryState(key))!.state, "sent");
    }),
  );
});

it.effect("B11 缺失收据/不确定投递不自动重试也不派发", () => {
  const state = makeFakeState();
  const provide = makeProvide(state);
  return provide(
    Effect.gen(function* () {
      const store = yield* TeamStore.TeamStore;
      const recovery = yield* Recovery.Recovery;
      const command = sendCommandId(TEST_WORKSPACE, "r", "msg-1", "m1", 1);
      yield* store.reserve({
        scope: SCOPE,
        message: "msg-1",
        text: "hello",
        member: "m1",
        attempt: 1,
        thread: memberThreadId(TEST_WORKSPACE, "r", "m1"),
        command,
        projectId: TEST_PROJECT,
        modelSelection: TEST_MODEL,
        createdBy,
        creationSource,
      });
      state.receipts.add(command);
      yield* store.record(
        {
          workspace: SCOPE.workspace,
          room: SCOPE.room,
          message: "msg-1",
          member: "m1",
          attempt: 1,
          revision: 0,
        },
        null,
        "uncertain",
      );

      const result = yield* recovery.recover(recoveryScope());
      assert.equal(result.dispatched, 0);
      assert.equal(result.uncertain, 1);
      assert.equal(state.sendCalls, 0);
    }),
  );
});

it.effect("B11 恢复重发保留工作树隔离与工具覆盖元数据", () => {
  const state = makeFakeState();
  const provide = makeProvide(state);
  return provide(
    Effect.gen(function* () {
      const store = yield* TeamStore.TeamStore;
      const recovery = yield* Recovery.Recovery;
      yield* store.createTasks(SCOPE, [writeTask()]);
      yield* store.reserve({
        scope: SCOPE,
        message: "task:a",
        text: "A",
        member: "m1",
        attempt: 1,
        thread: memberThreadId(TEST_WORKSPACE, "r", "m1"),
        command: sendCommandId(TEST_WORKSPACE, "r", "task:a", "m1", 1),
        projectId: TEST_PROJECT,
        modelSelection: TEST_MODEL,
        branch: "main",
        worktreePath: "D:/worktrees/ws-a",
        toolOverrides: { mcpServers: { serverA: true } },
        createdBy,
        creationSource,
      });

      const result = yield* recovery.recover(recoveryScope());
      assert.equal(result.dispatched, 1);
      assert.equal(state.sendCalls, 1);
      // The recovered thread.create carried the exact original isolation/tool metadata.
      assert.equal(state.threadCreates.length, 1);
      assert.equal(state.threadCreates[0]!.branch, "main");
      assert.equal(state.threadCreates[0]!.worktreePath, "D:/worktrees/ws-a");
      assert.deepEqual(state.threadCreates[0]!.toolOverrides, { mcpServers: { serverA: true } });
    }),
  );
});

it.effect("B11 遗留缺失隔离元数据的工作树投递关闭失败", () => {
  const state = makeFakeState();
  const provide = makeProvide(state);
  return provide(
    Effect.gen(function* () {
      const store = yield* TeamStore.TeamStore;
      const sql = yield* SqlClient.SqlClient;
      const recovery = yield* Recovery.Recovery;
      yield* store.createTasks(SCOPE, [writeTask()]);
      yield* store.reserve({
        scope: SCOPE,
        message: "task:a",
        text: "A",
        member: "m1",
        attempt: 1,
        thread: memberThreadId(TEST_WORKSPACE, "r", "m1"),
        command: sendCommandId(TEST_WORKSPACE, "r", "task:a", "m1", 1),
        projectId: TEST_PROJECT,
        modelSelection: TEST_MODEL,
        branch: "main",
        worktreePath: "D:/worktrees/ws-a",
        createdBy,
        creationSource,
      });
      // Simulate a legacy row written before the metadata fields existed.
      const rows = yield* sql<{ readonly body: string }>`
        SELECT body FROM yc_event WHERE workspace = ${SCOPE.workspace} AND room = ${SCOPE.room} AND id = 'task:a'`;
      const legacy = JSON.parse(rows[0]!.body) as Record<string, unknown>;
      delete legacy.branch;
      delete legacy.worktreePath;
      delete legacy.toolOverrides;
      yield* sql`
        UPDATE yc_event SET body = ${JSON.stringify(legacy)}
        WHERE workspace = ${SCOPE.workspace} AND room = ${SCOPE.room} AND id = 'task:a'`;

      const result = yield* recovery.recover(recoveryScope());
      assert.equal(result.dispatched, 0);
      assert.equal(result.uncertain, 1);
      assert.equal(state.sendCalls, 0);
    }),
  );
});

it.effect("B11 遗留投递事件语义重放且不覆盖原正文", () => {
  const state = makeFakeState();
  const provide = makeProvide(state);
  return provide(
    Effect.gen(function* () {
      const store = yield* TeamStore.TeamStore;
      const sql = yield* SqlClient.SqlClient;
      const recovery = yield* Recovery.Recovery;
      yield* store.reserve({
        scope: SCOPE,
        message: "msg-1",
        text: "hello",
        member: "m1",
        attempt: 1,
        thread: memberThreadId(TEST_WORKSPACE, "r", "m1"),
        command: sendCommandId(TEST_WORKSPACE, "r", "msg-1", "m1", 1),
        projectId: TEST_PROJECT,
        modelSelection: TEST_MODEL,
        createdBy,
        creationSource,
      });
      // Simulate a legacy delivery event body written before the metadata keys existed.
      const rows = yield* sql<{ readonly body: string }>`
        SELECT body FROM yc_event WHERE workspace = ${SCOPE.workspace} AND room = ${SCOPE.room} AND id = 'msg-1'`;
      const legacy = JSON.parse(rows[0]!.body) as Record<string, unknown>;
      delete legacy.branch;
      delete legacy.worktreePath;
      delete legacy.toolOverrides;
      const legacyBody = JSON.stringify(legacy);
      yield* sql`
        UPDATE yc_event SET body = ${legacyBody}
        WHERE workspace = ${SCOPE.workspace} AND room = ${SCOPE.room} AND id = 'msg-1'`;

      const result = yield* recovery.recover(recoveryScope());
      assert.equal(result.dispatched, 1);
      assert.equal(result.uncertain, 0);
      assert.equal(state.sendCalls, 1);

      // The legacy stored body is preserved, never overwritten with fresh metadata.
      const after = yield* sql<{ readonly body: string }>`
        SELECT body FROM yc_event WHERE workspace = ${SCOPE.workspace} AND room = ${SCOPE.room} AND id = 'msg-1'`;
      assert.equal(after[0]!.body, legacyBody);
    }),
  );
});

it.effect("B11 投递事件正文真实不一致仍冲突", () => {
  const state = makeFakeState();
  const provide = makeProvide(state);
  return provide(
    Effect.gen(function* () {
      const store = yield* TeamStore.TeamStore;
      const base = {
        scope: SCOPE,
        message: "msg-1",
        member: "m1",
        attempt: 1,
        thread: memberThreadId(TEST_WORKSPACE, "r", "m1"),
        command: sendCommandId(TEST_WORKSPACE, "r", "msg-1", "m1", 1),
        projectId: TEST_PROJECT,
        modelSelection: TEST_MODEL,
        createdBy,
        creationSource,
      };
      yield* store.reserve({ ...base, text: "hello" });

      const result = yield* store.reserve({ ...base, text: "different" }).pipe(Effect.result);
      assert.isTrue(Result.isFailure(result));
      if (Result.isFailure(result)) {
        assert.equal(result.failure._tag, "TeamStoreEventConflictError");
      }
    }),
  );
});

it.effect("B11 遗留只读直投递不因缺失任务而关闭失败", () => {
  const state = makeFakeState();
  const provide = makeProvide(state);
  return provide(
    Effect.gen(function* () {
      const store = yield* TeamStore.TeamStore;
      const sql = yield* SqlClient.SqlClient;
      const recovery = yield* Recovery.Recovery;
      yield* store.reserve({
        scope: SCOPE,
        message: "task:direct:abc123",
        text: "hi?",
        member: "m1",
        attempt: 1,
        thread: memberThreadId(TEST_WORKSPACE, "r", "m1"),
        command: sendCommandId(TEST_WORKSPACE, "r", "task:direct:abc123", "m1", 1),
        projectId: TEST_PROJECT,
        modelSelection: TEST_MODEL,
        createdBy,
        creationSource,
      });
      const rows = yield* sql<{ readonly body: string }>`
        SELECT body FROM yc_event WHERE workspace = ${SCOPE.workspace} AND room = ${SCOPE.room} AND id = 'task:direct:abc123'`;
      const legacy = JSON.parse(rows[0]!.body) as Record<string, unknown>;
      delete legacy.branch;
      delete legacy.worktreePath;
      delete legacy.toolOverrides;
      yield* sql`
        UPDATE yc_event SET body = ${JSON.stringify(legacy)}
        WHERE workspace = ${SCOPE.workspace} AND room = ${SCOPE.room} AND id = 'task:direct:abc123'`;

      const result = yield* recovery.recover(recoveryScope());
      assert.equal(result.dispatched, 1);
      assert.equal(result.uncertain, 0);
      assert.equal(state.sendCalls, 1);
    }),
  );
});

it.effect("B11 重启重放在途投递不重复启动", () => {
  const state = makeFakeState();
  const provide = makeProvide(state);
  return provide(
    Effect.gen(function* () {
      const bridge = yield* ThreadBridge.ThreadBridge;
      const recovery = yield* Recovery.Recovery;
      const first = yield* bridge.deliver({
        environmentId: TEST_ENV,
        workspace: TEST_WORKSPACE,
        room: "r",
        message: "msg-1",
        text: "hello",
        member: "m1",
        attempt: 1,
        projectId: TEST_PROJECT,
        modelSelection: TEST_MODEL,
        branch: "main",
        worktreePath: null,
        createdBy,
        creationSource,
      });
      assert.equal(first.status, "sent");

      const result = yield* recovery.recover(recoveryScope());
      assert.equal(result.active, 1);
      assert.equal(result.dispatched, 0);
      assert.equal(state.sendCalls, 1);
      assert.equal(state.startCalls, 1);
    }),
  );
});

it.effect("B11 ACP 中断错误保留同一会话并提示重试，零新建线程", () => {
  const state = makeFakeState();
  state.interruptError = { _tag: "AcpRequestError", code: -32603, errorMessage: "session lost" };
  const provide = makeProvide(state);
  return provide(
    Effect.gen(function* () {
      const store = yield* TeamStore.TeamStore;
      const leases = yield* FileLeaseStore.FileLeaseStore;
      const recovery = yield* Recovery.Recovery;
      yield* setupRunningTask(store, leases, SCOPE, newTask());

      const result = yield* recovery.pause(recoveryScope()).pipe(Effect.result);
      assert.isTrue(Result.isFailure(result));
      if (Result.isFailure(result)) {
        assert.equal(result.failure._tag, "RecoveryRetrySameSessionError");
      }
      assert.equal(state.createCalls, 0);
      assert.equal(state.interruptCalls.length, 1);
    }),
  );
});

it.effect("B11 ACP 恢复错误保留同一会话并提示重试，不新建替代会话", () => {
  const state = makeFakeState();
  state.sendError = { _tag: "ProviderAdapterResumeThreadError" };
  state.threads.set(memberThreadId(TEST_WORKSPACE, "r", "m1"), {
    projectId: TEST_PROJECT,
    interactionMode: "default",
    runtimeMode: "full-access",
    deletedAt: null,
  });
  state.receipts.add(createThreadCommandId(TEST_WORKSPACE, "r", "m1"));
  const provide = makeProvide(state);
  return provide(
    Effect.gen(function* () {
      const store = yield* TeamStore.TeamStore;
      const recovery = yield* Recovery.Recovery;
      yield* store.reserve({
        scope: SCOPE,
        message: "msg-1",
        text: "hello",
        member: "m1",
        attempt: 1,
        thread: memberThreadId(TEST_WORKSPACE, "r", "m1"),
        command: sendCommandId(TEST_WORKSPACE, "r", "msg-1", "m1", 1),
        projectId: TEST_PROJECT,
        modelSelection: TEST_MODEL,
        createdBy,
        creationSource,
      });

      const result = yield* recovery.recover(recoveryScope()).pipe(Effect.result);
      assert.isTrue(Result.isFailure(result));
      if (Result.isFailure(result)) {
        assert.equal(result.failure._tag, "RecoveryRetrySameSessionError");
      }
      assert.equal(state.createCalls, 0);
      assert.equal(state.sendCalls, 1);
    }),
  );
});
