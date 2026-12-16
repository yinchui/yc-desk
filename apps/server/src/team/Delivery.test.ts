import { assert, it } from "@effect/vitest";
import {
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
import * as Result from "effect/Result";
import * as Schema from "effect/Schema";
import * as SqlClient from "effect/sql/SqlClient";
import { expect, test } from "vite-plus/test";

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
} from "./Delivery.ts";
import * as TeamStore from "./TeamStore.ts";
import * as ThreadBridge from "./ThreadBridge.ts";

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

const sqlite = NodeSqliteClient.layer({ filename: ":memory:" });
const storeLayer = TeamStore.layer.pipe(Layer.provideMerge(sqlite));

const provideStore = <A, E, R>(effect: Effect.Effect<A, E, R>) =>
  Effect.gen(function* () {
    yield* runMigrations();
    return yield* effect;
  }).pipe(Effect.provide(storeLayer));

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
      yield* store.reserve({
        scope: { workspace: "ws", room: "r" },
        message: "msg",
        text: "hello",
        member: "a",
        attempt: 1,
        thread: "t1",
        command: "cmd-1",
        projectId: ProjectId.make("project:test"),
        modelSelection: { instanceId: ProviderInstanceId.make("test"), model: "test-model" },
        createdBy: "agent",
        creationSource: "server",
      });

      const key: TeamStore.Attempt = {
        workspace: "ws",
        room: "r",
        message: "msg",
        member: "a",
        attempt: 1,
        revision: 0,
      };
      const ticket = yield* store.claim(key);
      assert.isTrue(ticket !== null);
      if (ticket === null) return;
      assert.equal(ticket.input.commandId, "cmd-1");
      assert.equal(ticket.input.threadId, "t1");
      assert.equal(ticket.input.messageId, sendMessageId("ws", "r", "msg", "a", 1));
      assert.equal(ticket.input.text, "hello");
      assert.equal(ticket.input.mode, "queue");
      assert.equal(ticket.input.createdBy, "agent");

      // Claiming moved the delivery to "claimed"; a re-claim resumes with the same ticket.
      const claimed = yield* sql<{ readonly state: string }>`
        SELECT state FROM yc_delivery WHERE command = 'cmd-1'`;
      assert.equal(claimed[0]!.state, "claimed");
      const resumed = yield* store.claim(key);
      assert.isTrue(resumed !== null);
      if (resumed === null) return;
      assert.equal(resumed.input.commandId, "cmd-1");

      yield* store.record(key, "run-1", "sent");
      const done = yield* sql<{ readonly state: string; readonly run: string | null }>`
        SELECT state, run FROM yc_delivery WHERE command = 'cmd-1'`;
      assert.equal(done[0]!.state, "sent");
      assert.equal(done[0]!.run, "run-1");

      assert.equal((yield* store.recover({ workspace: "ws", room: "r" })).length, 0);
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

type FakeState = {
  readonly receipts: Set<string>;
  readonly threads: Map<string, FakeThread>;
  readonly runs: Map<string, string>;
  sendCalls: number;
  createCalls: number;
  sendFailure: boolean;
};

const makeFakeState = (): FakeState => ({
  receipts: new Set(),
  threads: new Map(),
  runs: new Map(),
  sendCalls: 0,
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
      if (command.type === "thread.create") {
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
    sendToThread: (input: { readonly commandId: string }) =>
      Effect.gen(function* () {
        state.sendCalls += 1;
        if (state.sendFailure) return yield* Effect.die("simulated send crash");
        state.receipts.add(input.commandId);
        const runId = RunId.make(`run:${state.sendCalls}`);
        state.runs.set(input.commandId, runId);
        return { run: { id: runId } } as unknown as ThreadManagementSendResult;
      }),
    getThreadRecords: (threadId: string, _fields: unknown) =>
      Effect.gen(function* () {
        const thread = state.threads.get(threadId);
        if (thread === undefined) return yield* new FakeThreadNotFound({ threadId });
        return { thread } as unknown;
      }),
  };
  return tm as unknown as ThreadManagementService["Service"];
};

const makeProvideBridge = (state: FakeState) => {
  const fakeTmLayer = Layer.succeed(ThreadManagementService, makeFakeTm(state));
  const bridgeLayer = ThreadBridge.layer.pipe(
    Layer.provideMerge(storeLayer),
    Layer.provide(fakeTmLayer),
  );
  return <A, E, R>(effect: Effect.Effect<A, E, R>) =>
    Effect.gen(function* () {
      yield* runMigrations();
      return yield* effect;
    }).pipe(Effect.provide(bridgeLayer));
};

const TEST_PROJECT = ProjectId.make("project:test");
const TEST_MODEL: ModelSelection = {
  instanceId: ProviderInstanceId.make("test"),
  model: "test-model",
};
const createdBy: OrchestrationV2Actor = "agent";
const creationSource: OrchestrationV2CreationSource = "server";

const makeRequest = (
  overrides: Partial<ThreadBridge.DeliverRequest> = {},
): ThreadBridge.DeliverRequest => ({
  workspace: "ws",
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
      assert.equal(state.createCalls, 1);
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
      const sendCmd = sendCommandId("ws", "r", request.message, "member-a", 1);
      // A prior process reserved, claimed, dispatched the send, and recorded its run.
      yield* store.reserve({
        scope: { workspace: "ws", room: "r" },
        message: request.message,
        text: request.text,
        member: "member-a",
        attempt: 1,
        thread: memberThreadId("ws", "r", "member-a"),
        command: sendCmd,
        projectId: request.projectId,
        modelSelection: request.modelSelection,
        createdBy: request.createdBy,
        creationSource: request.creationSource,
      });
      const key: TeamStore.Attempt = {
        workspace: "ws",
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
      // Crash after thread.create but before the send commits: the send fails.
      const crashed = yield* Effect.exit(bridge.deliver(request));
      assert.isTrue(Exit.isFailure(crashed));
      assert.equal(state.createCalls, 1);
      assert.equal(state.sendCalls, 1);

      // Restart replays the same ids; the create receipt skips re-creation, then the send runs once.
      state.sendFailure = false;
      const resumed = yield* bridge.deliver(request);
      assert.equal(resumed.status, "sent");
      assert.equal(state.createCalls, 1);
      assert.equal(state.sendCalls, 2);
    }),
  );
});

it.effect("B8 发送后崩溃标记 uncertain 且不重试", () => {
  const state = makeFakeState();
  const provide = makeProvideBridge(state);
  return provide(
    Effect.gen(function* () {
      const bridge = yield* ThreadBridge.ThreadBridge;
      const sql = yield* SqlClient.SqlClient;
      const request = makeRequest();
      const sendCmd = sendCommandId("ws", "r", request.message, "member-a", 1);

      // A completed send, then a crash that lost the recorded run id.
      const first = yield* bridge.deliver(request);
      assert.equal(first.status, "sent");
      yield* sql`UPDATE yc_delivery SET state = 'claimed', run = NULL WHERE command = ${sendCmd}`;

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

it.effect("B8 未知归属被拒绝且不发送", () => {
  const state = makeFakeState();
  const threadId = memberThreadId("ws", "r", "member-a");
  state.threads.set(threadId, {
    projectId: "project:other",
    interactionMode: "default",
    runtimeMode: "full-access",
    deletedAt: null,
  });
  state.receipts.add(createThreadCommandId("ws", "r", "member-a"));
  const provide = makeProvideBridge(state);
  return provide(
    Effect.gen(function* () {
      const bridge = yield* ThreadBridge.ThreadBridge;
      const result = yield* bridge.deliver(makeRequest()).pipe(Effect.result);
      assert.isTrue(Result.isFailure(result));
      if (Result.isFailure(result)) {
        assert.equal(result.failure._tag, "ThreadBridgeOwnershipError");
      }
      assert.equal(state.sendCalls, 0);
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
      const thread = state.threads.get(memberThreadId("ws", "r", "member-a"));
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
        workspace: "ws",
        room: "r",
        projectId: TEST_PROJECT,
        modelSelection: TEST_MODEL,
        branch: "main",
        worktreePath: null,
        createdBy,
        creationSource,
      };
      const result = yield* bridge.ensureRouterThread(input);
      assert.equal(result.threadId, routerThreadId("ws", "r"));
      const thread = state.threads.get(result.threadId);
      assert.equal(thread!.interactionMode, "plan");
      assert.equal(thread!.runtimeMode, "approval-required");
      assert.equal(thread!.projectId, TEST_PROJECT);

      yield* bridge.ensureRouterThread(input);
      assert.equal(state.createCalls, 1);
      assert.equal(result.commandId, routerCreateCommandId("ws", "r"));
    }),
  );
});

it.effect("B8 路由线程模式不符被拒绝", () => {
  const state = makeFakeState();
  state.threads.set(routerThreadId("ws", "r"), {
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
        workspace: "ws",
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
