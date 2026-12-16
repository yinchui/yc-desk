import { assert, it } from "@effect/vitest";
import { CommandId, MessageId, ProjectId, RunId, ThreadId } from "@t3tools/contracts";
import type { Member, Roster } from "@t3tools/contracts";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as Layer from "effect/Layer";
import { expect, test, vi } from "vite-plus/test";

import {
  ThreadManagementService,
  type ThreadManagementSendResult,
  type ThreadManagementServiceShape,
  type ThreadManagementWaitResult,
} from "../orchestration-v2/ThreadManagementService.ts";
import { route } from "./Route.ts";
import * as RouterSession from "./RouterSession.ts";

test("B5 显式提及与无负责人智能路由", () => {
  const x = { members: ["a", "b"], to: [], leader: null, auto: true, picks: ["b", "a", "b"] };
  expect(route(x)).toEqual(["b", "a"]);
  expect(route({ ...x, auto: false })).toBeNull();
  expect(route({ ...x, to: ["b"], leader: "a" })).toEqual(["b"]);
  expect(route({ ...x, to: ["ghost"] })).toBeNull();
});

const PROJECT = ProjectId.make("project:router");
const THREAD = ThreadId.make("thread:router");
const COMMAND = CommandId.make("command:router");
const MESSAGE = MessageId.make("message:router");
const RUN = RunId.make("run:router");

const member = (id: string, role = "核对", prompt = "核对单位"): Member => ({
  id,
  name: id,
  role,
  prompt,
  instance: "i",
  model: "m",
  tools: [],
  level: 0,
});
const ROSTER: Roster = { members: [member("a"), member("b")], leader: null };

const request = (
  overrides: Partial<RouterSession.RoutingRequest> = {},
): RouterSession.RoutingRequest => ({
  roster: ROSTER,
  to: [],
  auto: true,
  text: "hi",
  ...overrides,
});

const invocation = (
  overrides: Partial<RouterSession.RouterInvocation> = {},
): RouterSession.RouterInvocation => ({
  projectId: PROJECT,
  threadId: THREAD,
  commandId: COMMAND,
  messageId: MESSAGE,
  createdBy: "user",
  creationSource: "web",
  timeoutMs: 1000,
  ...overrides,
});

const sendResult = (): ThreadManagementSendResult =>
  ({ run: { id: RUN } }) as unknown as ThreadManagementSendResult;

const waitResult = (
  opts: {
    timedOut?: boolean;
    decision?: { picks: string[]; reason: string; ambiguous: boolean };
  } = {},
): ThreadManagementWaitResult =>
  ({
    threadId: THREAD,
    run: opts.decision
      ? { output: { value: opts.decision, submittedAt: "1970-01-01T00:00:00.000Z" } }
      : null,
    timedOut: opts.timedOut ?? false,
  }) as unknown as ThreadManagementWaitResult;

type Send = ThreadManagementServiceShape["sendToThread"];
type Wait = ThreadManagementServiceShape["waitForThread"];

type ThreadRecord = {
  readonly projectId: ProjectId;
  readonly interactionMode: string;
  readonly runtimeMode: string;
};
type Records = (_threadId: ThreadId) => Effect.Effect<{ readonly thread: ThreadRecord }, string>;

/** A dedicated read-only router thread: plan + approval-required, owned by the project. */
const verifiedThread = (overrides: Partial<ThreadRecord> = {}): ThreadRecord => ({
  projectId: PROJECT,
  interactionMode: "plan",
  runtimeMode: "approval-required",
  ...overrides,
});

const records =
  (thread: ThreadRecord): Records =>
  () =>
    Effect.succeed({ thread });

const provideThread = (send: Send, wait: Wait, rec: Records) =>
  Layer.succeed(ThreadManagementService, {
    sendToThread: send,
    waitForThread: wait,
    getThreadRecords: rec,
  } as unknown as ThreadManagementServiceShape);

const provideRouter =
  (send: Send, wait: Wait, rec: Records) =>
  <A, E, R>(effect: Effect.Effect<A, E, R>) =>
    effect.pipe(
      Effect.provide(RouterSession.layer.pipe(Layer.provide(provideThread(send, wait, rec)))),
    );

it.effect("B5 手动模式未点名不调用模型", () => {
  const send = vi.fn<Send>(() => Effect.succeed(sendResult()));
  const wait = vi.fn<Wait>(() => Effect.succeed(waitResult()));
  return provideRouter(
    send,
    wait,
    records(verifiedThread()),
  )(
    Effect.gen(function* () {
      const router = yield* RouterSession.RouterSession;
      const result = yield* router.route(request({ auto: false }), invocation());
      assert.isNull(result);
      expect(send).not.toHaveBeenCalled();
      expect(wait).not.toHaveBeenCalled();
    }),
  );
});

it.effect("B5 负责人优先且不调用模型", () => {
  const send = vi.fn<Send>(() => Effect.succeed(sendResult()));
  const wait = vi.fn<Wait>(() => Effect.succeed(waitResult()));
  return provideRouter(
    send,
    wait,
    records(verifiedThread()),
  )(
    Effect.gen(function* () {
      const router = yield* RouterSession.RouterSession;
      const result = yield* router.route(
        request({ roster: { members: ROSTER.members, leader: "a" } }),
        invocation(),
      );
      assert.deepEqual(result, ["a"]);
      expect(send).not.toHaveBeenCalled();
    }),
  );
});

it.effect("B5 @all 展开为当前成员快照并去重", () => {
  const send = vi.fn<Send>(() => Effect.succeed(sendResult()));
  const wait = vi.fn<Wait>(() => Effect.succeed(waitResult()));
  return provideRouter(
    send,
    wait,
    records(verifiedThread()),
  )(
    Effect.gen(function* () {
      const router = yield* RouterSession.RouterSession;
      const result = yield* router.route(request({ to: ["@all", "a"] }), invocation());
      assert.deepEqual(result, ["a", "b"]);
      expect(send).not.toHaveBeenCalled();
    }),
  );
});

it.effect("B5 正文 @ 不生成目标且不结构化发送", () => {
  const send = vi.fn<Send>(() => Effect.succeed(sendResult()));
  const wait = vi.fn<Wait>(() => Effect.succeed(waitResult()));
  return provideRouter(
    send,
    wait,
    records(verifiedThread()),
  )(
    Effect.gen(function* () {
      const router = yield* RouterSession.RouterSession;
      const result = yield* router.route(
        request({ auto: false, text: "请 @ghost 复核一下" }),
        invocation(),
      );
      assert.isNull(result);
      expect(send).not.toHaveBeenCalled();
    }),
  );
});

it.effect("B5 显式非法目标不调用模型", () => {
  const send = vi.fn<Send>(() => Effect.succeed(sendResult()));
  const wait = vi.fn<Wait>(() => Effect.succeed(waitResult()));
  return provideRouter(
    send,
    wait,
    records(verifiedThread()),
  )(
    Effect.gen(function* () {
      const router = yield* RouterSession.RouterSession;
      const result = yield* router.route(request({ to: ["ghost"] }), invocation());
      assert.isNull(result);
      expect(send).not.toHaveBeenCalled();
    }),
  );
});

it.effect("B5 显式有效目标与自动模式直接解析不调用模型", () => {
  const send = vi.fn<Send>(() => Effect.succeed(sendResult()));
  const wait = vi.fn<Wait>(() => Effect.succeed(waitResult()));
  return provideRouter(
    send,
    wait,
    records(verifiedThread()),
  )(
    Effect.gen(function* () {
      const router = yield* RouterSession.RouterSession;
      const result = yield* router.route(request({ to: ["b"] }), invocation());
      assert.deepEqual(result, ["b"]);
      expect(send).not.toHaveBeenCalled();
    }),
  );
});

it.effect("B5 非法负责人不调用模型", () => {
  const send = vi.fn<Send>(() => Effect.succeed(sendResult()));
  const wait = vi.fn<Wait>(() => Effect.succeed(waitResult()));
  return provideRouter(
    send,
    wait,
    records(verifiedThread()),
  )(
    Effect.gen(function* () {
      const router = yield* RouterSession.RouterSession;
      const result = yield* router.route(
        request({ roster: { members: ROSTER.members, leader: "ghost" } }),
        invocation(),
      );
      assert.isNull(result);
      expect(send).not.toHaveBeenCalled();
    }),
  );
});

it.effect("B5 自动路由校验模型输出并去重", () => {
  const send = vi.fn<Send>(() => Effect.succeed(sendResult()));
  const wait = vi.fn<Wait>(() =>
    Effect.succeed(
      waitResult({ decision: { picks: ["b", "a", "b"], reason: "科研优先", ambiguous: false } }),
    ),
  );
  return provideRouter(
    send,
    wait,
    records(verifiedThread()),
  )(
    Effect.gen(function* () {
      const router = yield* RouterSession.RouterSession;
      const result = yield* router.route(request(), invocation());
      assert.deepEqual(result, ["b", "a"]);
      expect(send).toHaveBeenCalledTimes(1);
      expect(wait).toHaveBeenCalledTimes(1);
    }),
  );
});

it.effect("B5 自动路由歧义返回 null", () => {
  const send = vi.fn<Send>(() => Effect.succeed(sendResult()));
  const wait = vi.fn<Wait>(() =>
    Effect.succeed(waitResult({ decision: { picks: ["a"], reason: "不确定", ambiguous: true } })),
  );
  return provideRouter(
    send,
    wait,
    records(verifiedThread()),
  )(
    Effect.gen(function* () {
      const router = yield* RouterSession.RouterSession;
      const result = yield* router.route(request(), invocation());
      assert.isNull(result);
    }),
  );
});

it.effect("B5 自动路由超时返回 null", () => {
  const send = vi.fn<Send>(() => Effect.succeed(sendResult()));
  const wait = vi.fn<Wait>(() => Effect.succeed(waitResult({ timedOut: true })));
  return provideRouter(
    send,
    wait,
    records(verifiedThread()),
  )(
    Effect.gen(function* () {
      const router = yield* RouterSession.RouterSession;
      const result = yield* router.route(request(), invocation());
      assert.isNull(result);
    }),
  );
});

it.effect("B5 自动路由无效输出返回 null", () => {
  const send = vi.fn<Send>(() => Effect.succeed(sendResult()));
  const wait = vi.fn<Wait>(() =>
    Effect.succeed(waitResult({ decision: { picks: ["ghost"], reason: "x", ambiguous: false } })),
  );
  return provideRouter(
    send,
    wait,
    records(verifiedThread()),
  )(
    Effect.gen(function* () {
      const router = yield* RouterSession.RouterSession;
      const result = yield* router.route(request(), invocation());
      assert.isNull(result);
    }),
  );
});

it.effect("B5 非 plan 线程不调用模型返回 null", () => {
  const send = vi.fn<Send>(() => Effect.succeed(sendResult()));
  const wait = vi.fn<Wait>(() => Effect.succeed(waitResult()));
  return provideRouter(
    send,
    wait,
    records(verifiedThread({ interactionMode: "default" })),
  )(
    Effect.gen(function* () {
      const router = yield* RouterSession.RouterSession;
      const result = yield* router.route(request(), invocation());
      assert.isNull(result);
      expect(send).not.toHaveBeenCalled();
    }),
  );
});

it.effect("B5 全权线程不调用模型返回 null", () => {
  const send = vi.fn<Send>(() => Effect.succeed(sendResult()));
  const wait = vi.fn<Wait>(() => Effect.succeed(waitResult()));
  return provideRouter(
    send,
    wait,
    records(verifiedThread({ runtimeMode: "full-access" })),
  )(
    Effect.gen(function* () {
      const router = yield* RouterSession.RouterSession;
      const result = yield* router.route(request(), invocation());
      assert.isNull(result);
      expect(send).not.toHaveBeenCalled();
    }),
  );
});

it.effect("B5 项目不匹配线程不调用模型返回 null", () => {
  const send = vi.fn<Send>(() => Effect.succeed(sendResult()));
  const wait = vi.fn<Wait>(() => Effect.succeed(waitResult()));
  const other = records(verifiedThread({ projectId: ProjectId.make("project:elsewhere") }));
  return provideRouter(
    send,
    wait,
    other,
  )(
    Effect.gen(function* () {
      const router = yield* RouterSession.RouterSession;
      const result = yield* router.route(request(), invocation());
      assert.isNull(result);
      expect(send).not.toHaveBeenCalled();
    }),
  );
});

it.effect("B5 线程记录不可读不调用模型返回 null", () => {
  const send = vi.fn<Send>(() => Effect.succeed(sendResult()));
  const wait = vi.fn<Wait>(() => Effect.succeed(waitResult()));
  const unreadable: Records = () => Effect.fail("unreadable");
  return provideRouter(
    send,
    wait,
    unreadable,
  )(
    Effect.gen(function* () {
      const router = yield* RouterSession.RouterSession;
      const result = yield* router.route(request(), invocation());
      assert.isNull(result);
      expect(send).not.toHaveBeenCalled();
    }),
  );
});

it.effect("B5 改派作废旧路由结果", () =>
  Effect.gen(function* () {
    const gate = yield* Deferred.make<ThreadManagementWaitResult>();
    const send = vi.fn<Send>(() => Effect.succeed(sendResult()));
    const wait = vi.fn<Wait>(() => Deferred.await(gate));
    const program = Effect.gen(function* () {
      const router = yield* RouterSession.RouterSession;
      const running = yield* Effect.forkChild(router.route(request(), invocation()), {
        startImmediately: true,
      });
      yield* router.invalidate();
      yield* Deferred.succeed(
        gate,
        waitResult({ decision: { picks: ["a"], reason: "r", ambiguous: false } }),
      );
      return yield* Fiber.join(running);
    });
    const result = yield* provideRouter(send, wait, records(verifiedThread()))(program);
    assert.isNull(result);
  }),
);
