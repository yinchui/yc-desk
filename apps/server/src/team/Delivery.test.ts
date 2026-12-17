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
import * as Exit from "effect/Exit";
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
  type ThreadManagementSendResult,
} from "../orchestration-v2/ThreadManagementService.ts";
import {
  createThreadCommandId,
  deliveryKey,
  memberThreadId,
  routerCreateCommandId,
  routerThreadId,
  sendCommandId,
  sendMessageId,
  workspaceKey,
} from "./Delivery.ts";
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

test("B8 独立线程绑定和去重投递", () => {
  expect(deliveryKey("r", "m", "a", 1)).not.toBe(deliveryKey("r", "m", "b", 1));
  expect(deliveryKey("r", "m", "a", 1)).not.toBe(deliveryKey("r", "m", "a", 2));
  expect(deliveryKey("r", "m", "a", 1)).toBe(deliveryKey("r", "m", "a", 1));
});

test("B8 确定性 ID 重放读取相同值", () => {
  expect(memberThreadId("ws", "r", "a")).toBe(memberThreadId("ws", "r", "a"));
  expect(createThreadCommandId("ws", "r", "a")).toBe(createThreadCommandId("ws", "r", "a"));
  expect(sendCommandId("ws", "r", "m", "a", 1)).toBe(sendCommandId("ws", "r", "m", "a", 1));
  expect(sendMessageId("ws", "r", "m", "a", 1)).toBe(sendMessageId("ws", "r", "m", "a", 1));
});

test("B8 同成员跨群聊获得不同线程", () => {
  expect(memberThreadId("ws", "room-a", "m")).not.toBe(memberThreadId("ws", "room-b", "m"));
  expect(routerThreadId("ws", "room-a")).not.toBe(routerThreadId("ws", "room-b"));
});

test("B8 workspaceKey 由本地环境与项目组合", () => {
  expect(workspaceKey(TEST_ENV, TEST_PROJECT)).toBe(`${TEST_ENV}:${TEST_PROJECT}`);
  expect(workspaceKey(EnvironmentId.make("env:1"), ProjectId.make("project:a"))).not.toBe(
    workspaceKey(EnvironmentId.make("env:2"), ProjectId.make("project:a")),
  );
});

const sqlite = NodeSqliteClient.layer({ filename: ":memory:" });
const storeLayer = TeamStore.layer.pipe(Layer.provideMerge(sqlite));

const provideStore = <A, E, R>(effect: Effect.Effect<A, E, R>) =>
  Effect.gen(function* () {
    yield* runMigrations();
    return yield* effect;
  }).pipe(Effect.provide(storeLayer));

const RESERVE_INPUT = {
  scope: { workspace: "ws", room: "r" },
  message: "m",
  text: "t",
  member: "a",
  attempt: 1,
  thread: "t1",
  command: "c1",
  projectId: TEST_PROJECT,
  modelSelection: TEST_MODEL,
  createdBy,
  creationSource,
} satisfies TeamStore.ReserveDeliveryInput;

const KEY: TeamStore.Attempt = {
  workspace: "ws",
  room: "r",
  message: "m",
  member: "a",
  attempt: 1,
  revision: 0,
};

it.effect("B8 reserve/replay 返回相同命令且不重复落行", () =>
  provideStore(
    Effect.gen(function* () {
      const store = yield* TeamStore.TeamStore;
      const sql = yield* SqlClient.SqlClient;
      assert.equal(yield* store.reserveDelivery("ws", "r", "msg", "a", 1, "cmd-1"), true);
      assert.equal(yield* store.reserveDelivery("ws", "r", "msg", "a", 1, "cmd-1"), false);
      const rows = yield* sql<{ readonly command: string }>`
        SELECT command FROM yc_delivery WHERE workspace = 'ws' AND room = 'r' AND msg = 'msg'`;
      assert.equal(rows.length, 1);
      assert.equal(rows[0]!.command, "cmd-1");
    }),
  ),
);

it.effect("B8 并发重复预留只插入一次", () =>
  provideStore(
    Effect.gen(function* () {
      const store = yield* TeamStore.TeamStore;
      const sql = yield* SqlClient.SqlClient;
      const [a, b] = yield* Effect.all(
        [
          store.reserveDelivery("ws", "r", "msg", "a", 1, "cmd-1"),
          store.reserveDelivery("ws", "r", "msg", "a", 1, "cmd-1"),
        ],
        { concurrency: 2 },
      );
      assert.deepEqual([a, b].toSorted(), [false, true]);
      const rows = yield* sql`SELECT command FROM yc_delivery`;
      assert.equal(rows.length, 1);
    }),
  ),
);

it.effect("B8 成员替换关闭旧绑定并归档历史", () =>
  provideStore(
    Effect.gen(function* () {
      const store = yield* TeamStore.TeamStore;
      const sql = yield* SqlClient.SqlClient;
      const scope = { workspace: "ws", room: "r" };
      assert.equal(yield* store.bindThread(scope, "a", "t1"), "bound");
      assert.equal(yield* store.bindThread(scope, "a", "t1"), "unchanged");
      assert.equal(yield* store.bindThread(scope, "a", "t2"), "replaced");

      const binding = yield* sql<{ readonly thread: string }>`
        SELECT thread FROM yc_binding WHERE workspace = 'ws' AND room = 'r' AND member = 'a'`;
      assert.equal(binding[0]!.thread, "t2");

      const archive = yield* sql<{ readonly body: string }>`
        SELECT body FROM yc_event WHERE workspace = 'ws' AND room = 'r' AND id LIKE 'thread-archive:%'`;
      assert.equal(archive.length, 1);
      const parsed = JSON.parse(archive[0]!.body) as {
        readonly type: string;
        readonly thread: string;
        readonly replacedBy: string;
      };
      assert.equal(parsed.type, "thread-archived");
      assert.equal(parsed.thread, "t1");
      assert.equal(parsed.replacedBy, "t2");
    }),
  ),
);

it.effect("B8 claim/record 状态转换与 recover 重放未确认投递", () =>
  provideStore(
    Effect.gen(function* () {
      const store = yield* TeamStore.TeamStore;
      const sql = yield* SqlClient.SqlClient;
      yield* store.reserve(RESERVE_INPUT);

      const ticket = yield* store.claim(KEY);
      assert.isTrue(ticket !== null);
      if (ticket === null) return;
      assert.equal(ticket.input.commandId, "c1");
      assert.equal(ticket.input.threadId, "t1");
      assert.equal(ticket.input.messageId, sendMessageId("ws", "r", "m", "a", 1));
      assert.equal(ticket.input.text, "t");
      assert.equal(ticket.input.mode, "queue");
      assert.equal(ticket.input.createdBy, "agent");

      const claimed = yield* sql<{ readonly state: string }>`
        SELECT state FROM yc_delivery WHERE command = 'c1'`;
      assert.equal(claimed[0]!.state, "claimed");
      const resumed = yield* store.claim(KEY);
      assert.isTrue(resumed !== null);
      if (resumed === null) return;
      assert.equal(resumed.input.commandId, "c1");

      yield* store.record(KEY, "run-1", "sent");
      const done = yield* sql<{ readonly state: string; readonly run: string | null }>`
        SELECT state, run FROM yc_delivery WHERE command = 'c1'`;
      assert.equal(done[0]!.state, "sent");
      assert.equal(done[0]!.run, "run-1");

      assert.equal((yield* store.recover({ workspace: "ws", room: "r" })).length, 0);
    }),
  ),
);

it.effect("B8 record 单调转换：sent 后 uncertain 不降级", () =>
  provideStore(
    Effect.gen(function* () {
      const store = yield* TeamStore.TeamStore;
      const sql = yield* SqlClient.SqlClient;
      yield* store.reserve(RESERVE_INPUT);
      yield* store.record(KEY, "run-1", "sent");
      yield* store.record(KEY, null, "uncertain");
      const row = yield* sql<{ readonly state: string; readonly run: string | null }>`
        SELECT state, run FROM yc_delivery WHERE command = 'c1'`;
      assert.equal(row[0]!.state, "sent");
      assert.equal(row[0]!.run, "run-1");
    }),
  ),
);

it.effect("B8 record 单调转换：uncertain 后 sent 升级", () =>
  provideStore(
    Effect.gen(function* () {
      const store = yield* TeamStore.TeamStore;
      const sql = yield* SqlClient.SqlClient;
      yield* store.reserve(RESERVE_INPUT);
      yield* store.record(KEY, null, "uncertain");
      yield* store.record(KEY, "run-2", "sent");
      const row = yield* sql<{ readonly state: string; readonly run: string | null }>`
        SELECT state, run FROM yc_delivery WHERE command = 'c1'`;
      assert.equal(row[0]!.state, "sent");
      assert.equal(row[0]!.run, "run-2");
    }),
  ),
);

it.effect("B8 record 单调转换：重复 sent 同 run 幂等、冲突 run 保留原值", () =>
  provideStore(
    Effect.gen(function* () {
      const store = yield* TeamStore.TeamStore;
      const sql = yield* SqlClient.SqlClient;
      yield* store.reserve(RESERVE_INPUT);
      yield* store.record(KEY, "run-1", "sent");
      yield* store.record(KEY, "run-1", "sent");
      yield* store.record(KEY, "run-2", "sent");
      const row = yield* sql<{ readonly state: string; readonly run: string | null }>`
        SELECT state, run FROM yc_delivery WHERE command = 'c1'`;
      assert.equal(row[0]!.state, "sent");
      assert.equal(row[0]!.run, "run-1");
    }),
  ),
);

type FakeThread = {
  readonly projectId: string;
  readonly interactionMode: string;
  readonly runtimeMode: string;
  readonly deletedAt: string | null;
};

class FakeThreadNotFound extends Schema.TaggedError<FakeThreadNotFound>()("FakeThreadNotFound", {
  threadId: Schema.String,
}) {
  override get message(): string {
    return `fake thread ${this.threadId} not found`;
  }
}

type FakeRun = { readonly id: string; readonly messageId: string };

type FakeState = {
  readonly receipts: Set<string>;
  readonly threads: Map<string, FakeThread>;
  readonly runByCommand: Map<string, FakeRun>;
  sendCalls: number;
  startCalls: number;
  createCalls: number;
  sendFailure: boolean;
};

const makeFakeState = (): FakeState => ({
  receipts: new Set(),
  threads: new Map(),
  runByCommand: new Map(),
  sendCalls: 0,
  startCalls: 0,
  createCalls: 0,
  sendFailure: false,
});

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
      }
      return Effect.succeed({ sequence: 0, storedEvents: [] });
    },
    sendToThread: (input: { readonly commandId: string; readonly messageId: string }) =>
      Effect.gen(function* () {
        state.sendCalls += 1;
        if (state.sendFailure) return yield* Effect.die("simulated send crash");
        const existing = state.runByCommand.get(input.commandId);
        if (existing !== undefined) {
          return { run: { id: RunId.make(existing.id) } } as unknown as ThreadManagementSendResult;
        }
        state.receipts.add(input.commandId);
        state.startCalls += 1;
        const id = `run:${state.startCalls}`;
        state.runByCommand.set(input.commandId, { id, messageId: input.messageId });
        return { run: { id: RunId.make(id) } } as unknown as ThreadManagementSendResult;
      }),
    getThreadRecords: (
      threadId: string,
      fields: ReadonlyArray<string>,
      filter?: { readonly runForMessageId?: string },
    ) =>
      Effect.gen(function* () {
        const thread = state.threads.get(threadId);
        if (thread === undefined) return yield* new FakeThreadNotFound({ threadId });
        const runs = fields.includes("runs")
          ? [...state.runByCommand.values()]
              .filter(
                (run) =>
                  filter?.runForMessageId === undefined || run.messageId === filter.runForMessageId,
              )
              .map((run) => ({ id: run.id, messageId: run.messageId }))
          : [];
        return { thread, runs } as unknown;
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

const makeProvideBridge = (
  state: FakeState,
  options: { readonly environmentId?: EnvironmentId; readonly projects?: ReadonlySet<string> } = {},
) => {
  const environmentId = options.environmentId ?? TEST_ENV;
  const projects = options.projects ?? new Set([TEST_PROJECT]);
  const fakeTmLayer = Layer.succeed(ThreadManagementService, makeFakeTm(state));
  const identityLayer = Layer.succeed(ServerEnvironmentIdentity, makeFakeIdentity(environmentId));
  const projectStoreLayer = Layer.succeed(ProjectStoreV2, makeFakeProjectStore(projects));
  const bridgeLayer = ThreadBridge.layer.pipe(
    Layer.provideMerge(storeLayer),
    Layer.provide(fakeTmLayer),
    Layer.provide(identityLayer),
    Layer.provide(projectStoreLayer),
  );
  return <A, E, R>(effect: Effect.Effect<A, E, R>) =>
    Effect.gen(function* () {
      yield* runMigrations();
      return yield* effect;
    }).pipe(Effect.provide(bridgeLayer));
};

const makeRequest = (
  overrides: Partial<ThreadBridge.DeliverRequest> = {},
): ThreadBridge.DeliverRequest => ({
  environmentId: TEST_ENV,
  workspace: TEST_WORKSPACE,
  room: "r",
  message: "msg-1",
  text: "hello",
  member: "member-a",
  attempt: 1,
  projectId: TEST_PROJECT,
  modelSelection: TEST_MODEL,
  branch: "main",
  worktreePath: null,
  createdBy,
  creationSource,
  ...overrides,
});

const isOwnershipError = Schema.is(ThreadBridge.ThreadBridgeOwnershipError);

const ownershipFailure = (effect: Effect.Effect<unknown, ThreadBridge.ThreadBridgeError>) =>
  Effect.gen(function* () {
    const result = yield* effect.pipe(Effect.result);
    assert.isTrue(Result.isFailure(result));
    if (Result.isFailure(result)) {
      assert.equal(result.failure._tag, "ThreadBridgeOwnershipError");
      if (isOwnershipError(result.failure)) {
        return result.failure.reason;
      }
    }
    return undefined;
  });

it.effect("B8 重复投递只发送并启动一次", () => {
  const state = makeFakeState();
  const provide = makeProvideBridge(state);
  return provide(
    Effect.gen(function* () {
      const bridge = yield* ThreadBridge.ThreadBridge;
      const first = yield* bridge.deliver(makeRequest());
      assert.equal(first.status, "sent");
      const second = yield* bridge.deliver(makeRequest());
      assert.equal(second.status, "replayed");
      assert.equal(second.commandId, first.commandId);
      assert.equal(second.runId, first.runId);
      assert.equal(state.sendCalls, 1);
      assert.equal(state.startCalls, 1);
      assert.equal(state.createCalls, 1);
    }),
  );
});

it.effect("B8 并发投递同一请求只启动一次", () => {
  const state = makeFakeState();
  const provide = makeProvideBridge(state);
  return provide(
    Effect.gen(function* () {
      const bridge = yield* ThreadBridge.ThreadBridge;
      const request = makeRequest();
      const [a, b] = yield* Effect.all([bridge.deliver(request), bridge.deliver(request)], {
        concurrency: 2,
      });
      assert.equal(state.startCalls, 1);
      assert.equal(state.createCalls, 1);
      assert.isTrue(a.runId !== null && b.runId !== null);
      assert.equal(a.runId, b.runId);
      assert.isTrue(a.status === "sent" || a.status === "replayed");
      assert.isTrue(b.status === "sent" || b.status === "replayed");
    }),
  );
});

it.effect("B8 收据已存在则不再发送", () => {
  const state = makeFakeState();
  const provide = makeProvideBridge(state);
  return provide(
    Effect.gen(function* () {
      const bridge = yield* ThreadBridge.ThreadBridge;
      const store = yield* TeamStore.TeamStore;
      const request = makeRequest();
      const sendCmd = sendCommandId(TEST_WORKSPACE, "r", request.message, "member-a", 1);
      yield* store.reserve({
        scope: { workspace: TEST_WORKSPACE, room: "r" },
        message: request.message,
        text: request.text,
        member: "member-a",
        attempt: 1,
        thread: memberThreadId(TEST_WORKSPACE, "r", "member-a"),
        command: sendCmd,
        projectId: request.projectId,
        modelSelection: request.modelSelection,
        branch: request.branch,
        worktreePath: request.worktreePath,
        createdBy: request.createdBy,
        creationSource: request.creationSource,
      });
      const key: TeamStore.Attempt = {
        workspace: TEST_WORKSPACE,
        room: "r",
        message: request.message,
        member: "member-a",
        attempt: 1,
        revision: 0,
      };
      yield* store.claim(key);
      yield* store.record(key, "run-0", "sent");
      state.receipts.add(sendCmd);

      const result = yield* bridge.deliver(request);
      assert.equal(result.status, "replayed");
      assert.equal(result.runId, "run-0");
      assert.equal(state.sendCalls, 0);
    }),
  );
});

it.effect("B8 创建后崩溃对账只重放一次发送", () => {
  const state = makeFakeState();
  state.sendFailure = true;
  const provide = makeProvideBridge(state);
  return provide(
    Effect.gen(function* () {
      const bridge = yield* ThreadBridge.ThreadBridge;
      const request = makeRequest();
      const crashed = yield* Effect.exit(bridge.deliver(request));
      assert.isTrue(Exit.isFailure(crashed));
      assert.equal(state.createCalls, 1);
      assert.equal(state.sendCalls, 1);

      state.sendFailure = false;
      const resumed = yield* bridge.deliver(request);
      assert.equal(resumed.status, "sent");
      assert.equal(state.createCalls, 1);
      assert.equal(state.sendCalls, 2);
      assert.equal(state.startCalls, 1);
    }),
  );
});

it.effect("B8 发送后崩溃经线程记录恢复 run", () => {
  const state = makeFakeState();
  const provide = makeProvideBridge(state);
  return provide(
    Effect.gen(function* () {
      const bridge = yield* ThreadBridge.ThreadBridge;
      const sql = yield* SqlClient.SqlClient;
      const request = makeRequest();
      const sendCmd = sendCommandId(TEST_WORKSPACE, "r", request.message, "member-a", 1);

      const first = yield* bridge.deliver(request);
      assert.equal(first.status, "sent");
      // Crash lost the recorded run id, but the thread records still hold the run.
      yield* sql`UPDATE yc_delivery SET state = 'claimed', run = NULL WHERE command = ${sendCmd}`;

      const before = state.sendCalls;
      const replayed = yield* bridge.deliver(request);
      assert.equal(replayed.status, "replayed");
      assert.equal(replayed.runId, first.runId);
      assert.equal(state.sendCalls, before);

      const row = yield* sql<{ readonly state: string; readonly run: string | null }>`
        SELECT state, run FROM yc_delivery WHERE command = ${sendCmd}`;
      assert.equal(row[0]!.state, "sent");
      assert.equal(row[0]!.run, first.runId);
    }),
  );
});

it.effect("B8 发送后线程记录无 run 标记 uncertain 且不重试", () => {
  const state = makeFakeState();
  const provide = makeProvideBridge(state);
  return provide(
    Effect.gen(function* () {
      const bridge = yield* ThreadBridge.ThreadBridge;
      const sql = yield* SqlClient.SqlClient;
      const request = makeRequest();
      const sendCmd = sendCommandId(TEST_WORKSPACE, "r", request.message, "member-a", 1);

      const first = yield* bridge.deliver(request);
      assert.equal(first.status, "sent");
      // Crash lost both the recorded run id and the thread-record run.
      yield* sql`UPDATE yc_delivery SET state = 'claimed', run = NULL WHERE command = ${sendCmd}`;
      state.runByCommand.clear();

      const before = state.sendCalls;
      const replayed = yield* bridge.deliver(request);
      assert.equal(replayed.status, "uncertain");
      assert.equal(replayed.runId, null);
      assert.equal(state.sendCalls, before);

      const row = yield* sql<{ readonly state: string }>`
        SELECT state FROM yc_delivery WHERE command = ${sendCmd}`;
      assert.equal(row[0]!.state, "uncertain");
    }),
  );
});

it.effect("B8 工作树线程仅含已提交版本并附通知", () => {
  const state = makeFakeState();
  const provide = makeProvideBridge(state);
  return provide(
    Effect.gen(function* () {
      const bridge = yield* ThreadBridge.ThreadBridge;
      const result = yield* bridge.deliver(makeRequest({ worktreePath: "D:/worktrees/ws-a" }));
      assert.equal(result.status, "sent");
      assert.isTrue(
        result.notice !== undefined && result.notice.includes("committed version only"),
      );
      const thread = state.threads.get(memberThreadId(TEST_WORKSPACE, "r", "member-a"));
      assert.equal(thread!.projectId, TEST_PROJECT);
    }),
  );
});

it.effect("B8 路由线程 plan + approval-required 且幂等", () => {
  const state = makeFakeState();
  const provide = makeProvideBridge(state);
  return provide(
    Effect.gen(function* () {
      const bridge = yield* ThreadBridge.ThreadBridge;
      const input = {
        environmentId: TEST_ENV,
        workspace: TEST_WORKSPACE,
        room: "r",
        projectId: TEST_PROJECT,
        modelSelection: TEST_MODEL,
        branch: "main",
        worktreePath: null,
        createdBy,
        creationSource,
      };
      const result = yield* bridge.ensureRouterThread(input);
      assert.equal(result.threadId, routerThreadId(TEST_WORKSPACE, "r"));
      const thread = state.threads.get(result.threadId);
      assert.equal(thread!.interactionMode, "plan");
      assert.equal(thread!.runtimeMode, "approval-required");
      assert.equal(thread!.projectId, TEST_PROJECT);

      yield* bridge.ensureRouterThread(input);
      assert.equal(state.createCalls, 1);
      assert.equal(result.commandId, routerCreateCommandId(TEST_WORKSPACE, "r"));
    }),
  );
});

it.effect("B8 路由线程模式不符被拒绝", () => {
  const state = makeFakeState();
  state.threads.set(routerThreadId(TEST_WORKSPACE, "r"), {
    projectId: TEST_PROJECT,
    interactionMode: "default",
    runtimeMode: "full-access",
    deletedAt: null,
  });
  const provide = makeProvideBridge(state);
  return provide(
    Effect.gen(function* () {
      const bridge = yield* ThreadBridge.ThreadBridge;
      const input = {
        environmentId: TEST_ENV,
        workspace: TEST_WORKSPACE,
        room: "r",
        projectId: TEST_PROJECT,
        modelSelection: TEST_MODEL,
        branch: "main",
        worktreePath: null,
        createdBy,
        creationSource,
      };
      const result = yield* bridge.ensureRouterThread(input).pipe(Effect.result);
      assert.isTrue(Result.isFailure(result));
    }),
  );
});

it.effect("B8 未知归属被拒绝且不发送", () => {
  const state = makeFakeState();
  const threadId = memberThreadId(TEST_WORKSPACE, "r", "member-a");
  state.threads.set(threadId, {
    projectId: "project:other",
    interactionMode: "default",
    runtimeMode: "full-access",
    deletedAt: null,
  });
  state.receipts.add(createThreadCommandId(TEST_WORKSPACE, "r", "member-a"));
  const provide = makeProvideBridge(state);
  return provide(
    Effect.gen(function* () {
      const bridge = yield* ThreadBridge.ThreadBridge;
      const reason = yield* ownershipFailure(bridge.deliver(makeRequest()));
      assert.equal(reason, "thread-project-mismatch");
      assert.equal(state.sendCalls, 0);
    }),
  );
});

it.effect("B8 错误环境被拒绝且不发送", () => {
  const state = makeFakeState();
  const provide = makeProvideBridge(state);
  return provide(
    Effect.gen(function* () {
      const bridge = yield* ThreadBridge.ThreadBridge;
      const otherEnv = EnvironmentId.make("env:other");
      const reason = yield* ownershipFailure(
        bridge.deliver(
          makeRequest({ environmentId: otherEnv, workspace: workspaceKey(otherEnv, TEST_PROJECT) }),
        ),
      );
      assert.equal(reason, "environment-mismatch");
      assert.equal(state.sendCalls, 0);
    }),
  );
});

it.effect("B8 缺失项目被拒绝且不发送", () => {
  const state = makeFakeState();
  const provide = makeProvideBridge(state, { projects: new Set() });
  return provide(
    Effect.gen(function* () {
      const bridge = yield* ThreadBridge.ThreadBridge;
      const reason = yield* ownershipFailure(bridge.deliver(makeRequest()));
      assert.equal(reason, "project-missing");
      assert.equal(state.sendCalls, 0);
    }),
  );
});

it.effect("B8 workspace 与 workspaceKey 不符被拒绝且不发送", () => {
  const state = makeFakeState();
  const provide = makeProvideBridge(state);
  return provide(
    Effect.gen(function* () {
      const bridge = yield* ThreadBridge.ThreadBridge;
      const reason = yield* ownershipFailure(
        bridge.deliver(makeRequest({ workspace: "wrong-workspace" })),
      );
      assert.equal(reason, "workspace-mismatch");
      assert.equal(state.sendCalls, 0);
    }),
  );
});
