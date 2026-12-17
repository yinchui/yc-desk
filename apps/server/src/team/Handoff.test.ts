import { assert, it } from "@effect/vitest";
import {
  EnvironmentId,
  ProjectId,
  ProviderInstanceId,
  RunId,
  ThreadId,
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
import { memberThreadId, workspaceKey } from "./Delivery.ts";
import { encodeHandoffEvent, wake } from "./Handoff.ts";
import * as TeamRelay from "./TeamRelay.ts";
import * as TeamStore from "./TeamStore.ts";
import * as ThreadBridge from "./ThreadBridge.ts";

test("B10 成员定向交接与循环保护", () => {
  expect(wake("progress", 0, 4, false)).toBe(false);
  expect(wake("mention", 4, 4, false)).toBe(false);
  expect(wake("mention", 1, 4, true)).toBe(false);
  expect(wake("review", 2, 4, false)).toBe(true);
});

test("B10 wake 边界与 ready/review 行为", () => {
  expect(wake("mention", 0, 4, false)).toBe(true);
  expect(wake("mention", 3, 4, false)).toBe(true);
  expect(wake("mention", -1, 4, false)).toBe(false);
  expect(wake("mention", 5, 4, false)).toBe(false);
  expect(wake("ready", 0, 4, false)).toBe(true);
  expect(wake("review", 3, 4, false)).toBe(true);
});

const TEST_ENV = EnvironmentId.make("env:test");
const TEST_PROJECT = ProjectId.make("project:test");
const TEST_WORKSPACE = workspaceKey(TEST_ENV, TEST_PROJECT);
const TEST_MODEL: ModelSelection = {
  instanceId: ProviderInstanceId.make("test"),
  model: "test-model",
};
const createdBy: OrchestrationV2Actor = "agent";
const creationSource: OrchestrationV2CreationSource = "server";

const rosterJson = (ids: readonly string[]): string =>
  JSON.stringify({
    members: ids.map((id) => ({
      id,
      name: id,
      role: "member",
      prompt: "You are a team member.",
      instance: "inst",
      model: "model",
      tools: [],
      level: 1,
    })),
    leader: null,
  });

type SeedBinding = {
  readonly workspace: string;
  readonly room: string;
  readonly member: string;
  readonly thread: string;
};

const seed = (workspace: string, bindings: readonly SeedBinding[], memberIds: readonly string[]) =>
  Effect.gen(function* () {
    const sql = yield* SqlClient.SqlClient;
    yield* sql`
      INSERT INTO yc_workspace (workspace, revision, mode, policy, roster)
      VALUES (${workspace}, 0, 'team', '{}', ${rosterJson(memberIds)})`;
    for (const binding of bindings) {
      yield* sql`
        INSERT INTO yc_binding (workspace, room, member, thread)
        VALUES (${binding.workspace}, ${binding.room}, ${binding.member}, ${binding.thread})`;
    }
  });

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
        if (state.sendFailure) return yield* Effect.die("simulated send crash");
        state.sendCalls += 1;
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

const makeProvideRelay = (
  state: FakeState,
  options: {
    readonly environmentId?: EnvironmentId;
    readonly projects?: ReadonlySet<string>;
    readonly cap?: number;
  } = {},
) => {
  const environmentId = options.environmentId ?? TEST_ENV;
  const projects = options.projects ?? new Set([TEST_PROJECT]);
  const sqlite = NodeSqliteClient.layer({ filename: ":memory:" });
  const storeLayer = TeamStore.layer.pipe(Layer.provideMerge(sqlite));
  const bridgeLayer = ThreadBridge.layer.pipe(
    Layer.provideMerge(storeLayer),
    Layer.provide(Layer.succeed(ThreadManagementService, makeFakeTm(state))),
    Layer.provide(Layer.succeed(ServerEnvironmentIdentity, makeFakeIdentity(environmentId))),
    Layer.provide(Layer.succeed(ProjectStoreV2, makeFakeProjectStore(projects))),
  );
  const relayLayer = TeamRelay.layer.pipe(
    Layer.provideMerge(bridgeLayer),
    Layer.provide(Layer.succeed(TeamRelay.TeamRelayConfig, { cap: options.cap ?? 4 })),
  );
  return <A, E, R>(effect: Effect.Effect<A, E, R>) =>
    Effect.gen(function* () {
      yield* runMigrations();
      return yield* effect;
    }).pipe(Effect.provide(relayLayer));
};

const room = "r";
const threadA = memberThreadId(TEST_WORKSPACE, room, "a");
const threadB = memberThreadId(TEST_WORKSPACE, room, "b");

const sendInput = (
  overrides: Partial<TeamRelay.TeamRelaySendInput> = {},
): TeamRelay.TeamRelaySendInput => ({
  environmentId: TEST_ENV,
  projectId: TEST_PROJECT,
  callerThreadId: threadA,
  modelSelection: TEST_MODEL,
  branch: "main",
  worktreePath: null,
  createdBy,
  creationSource,
  kind: "mention",
  targetMemberId: "b",
  text: "please handle this",
  replyTo: null,
  clientRequestId: "c1",
  ...overrides,
});

const seedAb = (workspace = TEST_WORKSPACE) =>
  seed(
    workspace,
    [
      { workspace, room, member: "a", thread: threadA },
      { workspace, room, member: "b", thread: threadB },
    ],
    ["a", "b"],
  );

it.effect("B10 定向提及投递唤醒目标并写入结构化事件", () => {
  const state = makeFakeState();
  const provide = makeProvideRelay(state);
  return provide(
    Effect.gen(function* () {
      yield* seedAb();
      const relay = yield* TeamRelay.TeamRelay;
      const receipt = yield* relay.send(sendInput());
      assert.equal(receipt.delivered, true);
      assert.equal(receipt.paused, false);
      assert.equal(receipt.depth, 0);
      assert.isTrue(receipt.messageId !== null);
      assert.isTrue(receipt.runId !== null);

      const sql = yield* SqlClient.SqlClient;
      const events = yield* sql<{ readonly body: string }>`
        SELECT body FROM yc_event WHERE workspace = ${TEST_WORKSPACE} AND room = ${room} AND id = ${receipt.eventId}`;
      assert.equal(events.length, 1);
      const body = JSON.parse(events[0]!.body) as Record<string, unknown>;
      assert.deepEqual(Object.keys(body).sort(), [
        "depth",
        "kind",
        "replyTo",
        "sender",
        "target",
        "text",
        "type",
      ]);
      assert.equal(body.kind, "mention");
      assert.equal(body.target, "b");
      assert.equal(body.sender, "a");
      assert.equal(body.text, "please handle this");

      const deliveries = yield* sql<{ readonly state: string }>`
        SELECT state FROM yc_delivery WHERE workspace = ${TEST_WORKSPACE} AND room = ${room} AND msg = ${receipt.messageId}`;
      assert.equal(deliveries.length, 1);
    }),
  );
});

it.effect("B10 重复 clientRequestId 返回原收据且不重复投递", () => {
  const state = makeFakeState();
  const provide = makeProvideRelay(state);
  return provide(
    Effect.gen(function* () {
      yield* seedAb();
      const relay = yield* TeamRelay.TeamRelay;
      const first = yield* relay.send(sendInput());
      const second = yield* relay.send(sendInput());
      assert.deepEqual(second, first);
      assert.equal(second.delivered, true);
      assert.isTrue(second.runId !== null);
      assert.equal(state.sendCalls, 1);

      const sql = yield* SqlClient.SqlClient;
      const deliveries = yield* sql<{ readonly msg: string }>`
        SELECT msg FROM yc_delivery WHERE workspace = ${TEST_WORKSPACE} AND room = ${room}`;
      assert.equal(deliveries.length, 1);
    }),
  );
});

it.effect("B10 相同 clientRequestId 不同正文冲突", () => {
  const state = makeFakeState();
  const provide = makeProvideRelay(state);
  return provide(
    Effect.gen(function* () {
      yield* seedAb();
      const relay = yield* TeamRelay.TeamRelay;
      yield* relay.send(sendInput());
      const result = yield* relay.send(sendInput({ text: "a different body" })).pipe(Effect.result);
      assert.isTrue(Result.isFailure(result));
      if (Result.isFailure(result)) {
        assert.equal(result.failure._tag, "TeamRelayConflictError");
      }
    }),
  );
});

it.effect("B10 普通进度日志带 @ 不唤醒不投递", () => {
  const state = makeFakeState();
  const provide = makeProvideRelay(state);
  return provide(
    Effect.gen(function* () {
      yield* seedAb();
      const relay = yield* TeamRelay.TeamRelay;
      const receipt = yield* relay.send(
        sendInput({ kind: "progress", text: "log note @b please see", clientRequestId: "p1" }),
      );
      assert.equal(receipt.delivered, false);
      assert.equal(receipt.paused, false);
      assert.equal(receipt.messageId, null);
      assert.equal(receipt.runId, null);

      const sql = yield* SqlClient.SqlClient;
      const deliveries = yield* sql<{ readonly msg: string }>`
        SELECT msg FROM yc_delivery WHERE workspace = ${TEST_WORKSPACE} AND room = ${room} AND msg = 'deliver:p1'`;
      assert.equal(deliveries.length, 0);
      assert.equal(state.sendCalls, 0);
    }),
  );
});

it.effect("B10 两成员互相点名（无 replyTo）直到深度上限暂停并请求用户介入", () => {
  const state = makeFakeState();
  const provide = makeProvideRelay(state);
  return provide(
    Effect.gen(function* () {
      yield* seedAb();
      const relay = yield* TeamRelay.TeamRelay;

      // No replyTo anywhere: depth must still accumulate server-side, never reset by omission.
      const m1 = yield* relay.send(
        sendInput({ callerThreadId: threadA, targetMemberId: "b", clientRequestId: "m1" }),
      );
      const m2 = yield* relay.send(
        sendInput({ callerThreadId: threadB, targetMemberId: "a", clientRequestId: "m2" }),
      );
      const m3 = yield* relay.send(
        sendInput({ callerThreadId: threadA, targetMemberId: "b", clientRequestId: "m3" }),
      );
      const m4 = yield* relay.send(
        sendInput({ callerThreadId: threadB, targetMemberId: "a", clientRequestId: "m4" }),
      );
      const m5 = yield* relay.send(
        sendInput({ callerThreadId: threadA, targetMemberId: "b", clientRequestId: "m5" }),
      );

      assert.equal(m1.depth, 0);
      assert.equal(m2.depth, 1);
      assert.equal(m3.depth, 2);
      assert.equal(m4.depth, 3);
      assert.equal(m5.depth, 4);
      assert.equal(m5.delivered, false);
      assert.equal(m5.paused, true);
      assert.equal(m5.messageId, null);

      // Four wake deliveries, never a fifth: the cap bounds the ping-pong.
      assert.equal(state.sendCalls, 4);
      const sql = yield* SqlClient.SqlClient;
      const deliveries = yield* sql<{ readonly msg: string }>`
        SELECT msg FROM yc_delivery WHERE workspace = ${TEST_WORKSPACE} AND room = ${room}`;
      assert.equal(deliveries.length, 4);
    }),
  );
});

it.effect("B10 有效 replyTo 递增且伪造/跨群聊 replyTo 不能重置接力深度", () => {
  const state = makeFakeState();
  const provide = makeProvideRelay(state);
  return provide(
    Effect.gen(function* () {
      yield* seedAb();
      const relay = yield* TeamRelay.TeamRelay;
      const sql = yield* SqlClient.SqlClient;

      // A -> B depth 0.
      const m1 = yield* relay.send(
        sendInput({ callerThreadId: threadA, targetMemberId: "b", clientRequestId: "r1" }),
      );
      assert.equal(m1.depth, 0);

      // Valid replyTo increments: B -> A replies to r1's event.
      const m2 = yield* relay.send(
        sendInput({
          callerThreadId: threadB,
          targetMemberId: "a",
          clientRequestId: "r2",
          replyTo: "handoff:r1",
        }),
      );
      assert.equal(m2.depth, 1);

      // Forged replyTo (nonexistent) cannot reset depth: A -> B still accumulates to 2.
      const m3 = yield* relay.send(
        sendInput({
          callerThreadId: threadA,
          targetMemberId: "b",
          clientRequestId: "r3",
          replyTo: "handoff:ghost",
        }),
      );
      assert.equal(m3.depth, 2);

      // A handoff event in another room is not a valid parent: cross-room replyTo cannot reset depth.
      yield* sql`
        INSERT INTO yc_event (workspace, room, id, body)
        VALUES (${TEST_WORKSPACE}, 'other', 'handoff:other', ${encodeHandoffEvent({
          type: "handoff",
          kind: "mention",
          target: "b",
          sender: "a",
          text: "other room",
          replyTo: null,
          depth: 5,
        })})`;
      const m4 = yield* relay.send(
        sendInput({
          callerThreadId: threadB,
          targetMemberId: "a",
          clientRequestId: "r4",
          replyTo: "handoff:other",
        }),
      );
      assert.equal(m4.depth, 3);
    }),
  );
});

it.effect("B10 reset 用户边界开启新链条且进度事件不重置接力深度", () => {
  const state = makeFakeState();
  const provide = makeProvideRelay(state);
  return provide(
    Effect.gen(function* () {
      yield* seedAb();
      const relay = yield* TeamRelay.TeamRelay;

      const m1 = yield* relay.send(
        sendInput({ callerThreadId: threadA, targetMemberId: "b", clientRequestId: "s1" }),
      );
      assert.equal(m1.depth, 0);

      // A plain progress event must not reset (nor advance) the loop depth.
      yield* relay.send(
        sendInput({ kind: "progress", callerThreadId: threadB, clientRequestId: "s-progress" }),
      );

      const m2 = yield* relay.send(
        sendInput({ callerThreadId: threadB, targetMemberId: "a", clientRequestId: "s2" }),
      );
      assert.equal(m2.depth, 1);

      // A user-turn boundary restarts the chain.
      yield* relay.reset({ workspace: TEST_WORKSPACE, room });
      const m3 = yield* relay.send(
        sendInput({ callerThreadId: threadA, targetMemberId: "b", clientRequestId: "s3" }),
      );
      assert.equal(m3.depth, 0);
    }),
  );
});

it.effect("B10 ready/review 集成唤醒路径", () => {
  const state = makeFakeState();
  const provide = makeProvideRelay(state);
  return provide(
    Effect.gen(function* () {
      yield* seedAb();
      const relay = yield* TeamRelay.TeamRelay;
      const ready = yield* relay.send(sendInput({ kind: "ready", clientRequestId: "ready-1" }));
      assert.equal(ready.delivered, true);
      assert.equal(ready.paused, false);
      const review = yield* relay.send(
        sendInput({
          kind: "review",
          callerThreadId: threadB,
          targetMemberId: "a",
          clientRequestId: "review-1",
        }),
      );
      assert.equal(review.delivered, true);
      assert.equal(review.depth, 1);
    }),
  );
});

it.effect("B10 伪造身份、非成员、跨群聊与跨工作区被拒绝", () => {
  const state = makeFakeState();
  const provide = makeProvideRelay(state);
  return provide(
    Effect.gen(function* () {
      const relay = yield* TeamRelay.TeamRelay;
      yield* seed(
        TEST_WORKSPACE,
        [
          { workspace: TEST_WORKSPACE, room, member: "a", thread: threadA },
          { workspace: TEST_WORKSPACE, room, member: "b", thread: threadB },
          {
            workspace: TEST_WORKSPACE,
            room: "other",
            member: "c",
            thread: ThreadId.make("thread:c"),
          },
        ],
        ["a", "b", "c"],
      );

      const forged = yield* relay
        .send(sendInput({ callerThreadId: ThreadId.make("thread:unknown") }))
        .pipe(Effect.result);
      assert.isTrue(Result.isFailure(forged));
      if (Result.isFailure(forged))
        assert.equal(forged.failure._tag, "TeamRelayCallerNotMemberError");

      const nonMember = yield* relay
        .send(sendInput({ targetMemberId: "ghost", clientRequestId: "n1" }))
        .pipe(Effect.result);
      assert.isTrue(Result.isFailure(nonMember));
      if (Result.isFailure(nonMember))
        assert.equal(nonMember.failure._tag, "TeamRelayTargetNotMemberError");

      const crossRoom = yield* relay
        .send(sendInput({ targetMemberId: "c", clientRequestId: "r1" }))
        .pipe(Effect.result);
      assert.isTrue(Result.isFailure(crossRoom));
      if (Result.isFailure(crossRoom))
        assert.equal(crossRoom.failure._tag, "TeamRelayCrossRoomError");

      yield* seed(
        "other-ws",
        [{ workspace: "other-ws", room, member: "a", thread: ThreadId.make("thread:a-other") }],
        ["a"],
      );
      const crossWorkspace = yield* relay
        .send(sendInput({ callerThreadId: ThreadId.make("thread:a-other"), clientRequestId: "w1" }))
        .pipe(Effect.result);
      assert.isTrue(Result.isFailure(crossWorkspace));
      if (Result.isFailure(crossWorkspace))
        assert.equal(crossWorkspace.failure._tag, "TeamRelayCrossWorkspaceError");

      assert.equal(state.sendCalls, 0);
    }),
  );
});

it.effect("B10 投递失败后重试不谎报 delivered 且成功后可愈合", () => {
  const state = makeFakeState();
  const provide = makeProvideRelay(state);
  return provide(
    Effect.gen(function* () {
      yield* seedAb();
      const relay = yield* TeamRelay.TeamRelay;

      // First attempt: the delivery crashes after the handoff event is written.
      state.sendFailure = true;
      const first = yield* Effect.exit(relay.send(sendInput()));
      assert.isTrue(Exit.isFailure(first));

      // Retry while still failing: must never claim delivered:true (the message is undelivered).
      const retry = yield* Effect.exit(relay.send(sendInput()));
      assert.isTrue(Exit.isFailure(retry));

      // Once the send path recovers, the same clientRequestId heals to a real delivery.
      state.sendFailure = false;
      const healed = yield* relay.send(sendInput());
      assert.equal(healed.delivered, true);
      assert.equal(healed.depth, 0);
      assert.isTrue(healed.runId !== null);
      assert.equal(state.sendCalls, 1);

      // A further replay returns the same receipt and never sends twice.
      const replay = yield* relay.send(sendInput());
      assert.deepEqual(replay, healed);
      assert.equal(state.sendCalls, 1);
    }),
  );
});
