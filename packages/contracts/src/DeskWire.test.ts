import { assert, it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";
import { expect, test } from "vite-plus/test";

import {
  acceptScope,
  decodeDeskActionBody,
  DeskCommand,
  DeskCursor,
  DeskError,
  DeskEvent,
  DeskReceipt,
} from "./DeskWire.ts";

test("C12 接通本地 RPC、团队服务和事件重放", () => {
  expect(acceptScope(true, true, "p", "p")).toBe(true);
  expect(acceptScope(false, true, "p", "p")).toBe(false);
  expect(acceptScope(true, true, "p", "q")).toBe(false);
  expect(acceptScope(true, false, "p", "p")).toBe(false);
});

const decodeCommandUnknown = Schema.decodeUnknownSync(DeskCommand);
const decodeCursor = Schema.decodeSync(DeskCursor);
const decodeCursorUnknown = Schema.decodeUnknownSync(DeskCursor);
const decodeReceipt = Schema.decodeSync(DeskReceipt);
const decodeReceiptUnknown = Schema.decodeUnknownSync(DeskReceipt);
const decodeEvent = Schema.decodeSync(DeskEvent);
const decodeEventUnknown = Schema.decodeUnknownSync(DeskEvent);
const decodeError = Schema.decodeSync(DeskError);
const decodeErrorUnknown = Schema.decodeUnknownSync(DeskError);

const command = (overrides: Record<string, unknown> = {}) =>
  decodeCommandUnknown({
    projectId: "p",
    room: "r",
    requestId: "req-1",
    revision: 0,
    action: "draft",
    body: { targets: [], candidates: [], draft: "d", discuss: false },
    ...overrides,
  });

test("C12 未知动作拒绝", () => {
  expect(() => command({ action: "fly" })).toThrow();
});

test("C12 畸形命令拒绝", () => {
  expect(() => decodeCommandUnknown({ action: "draft" })).toThrow();
  expect(() => command({ requestId: 7 })).toThrow();
  expect(() => command({ revision: "zero" })).toThrow();
});

it.effect("C12 动作 body 必须按动作 schema 解码", () =>
  Effect.gen(function* () {
    // A structurally valid command whose body does not match the action schema must not run.
    expect(command({ action: "draft", body: { targets: ["m"], discuss: false } }).action).toBe(
      "draft",
    );
    assert.strictEqual(
      (yield* Effect.exit(decodeDeskActionBody("draft", { targets: [], discuss: false })))._tag,
      "Failure",
    );
    assert.strictEqual(
      (yield* Effect.exit(decodeDeskActionBody("draft", "raw-json-string")))._tag,
      "Failure",
    );
    assert.strictEqual(
      (yield* Effect.exit(
        decodeDeskActionBody("draft", { targets: [], candidates: [], draft: "d", discuss: false }),
      ))._tag,
      "Success",
    );
    assert.strictEqual(
      (yield* Effect.exit(decodeDeskActionBody("choose", { choice: "fly" })))._tag,
      "Failure",
    );
    assert.strictEqual(
      (yield* Effect.exit(
        decodeDeskActionBody("choose", {
          choice: "confirm",
          roster: { members: [], leader: null },
        }),
      ))._tag,
      "Success",
    );
    assert.strictEqual(
      (yield* Effect.exit(decodeDeskActionBody("post", { text: "q?" })))._tag,
      "Failure",
    );
    assert.strictEqual(
      (yield* Effect.exit(decodeDeskActionBody("post", { text: "q?", to: [], auto: false })))._tag,
      "Success",
    );
    assert.strictEqual(
      (yield* Effect.exit(
        decodeDeskActionBody("post", {
          text: "t",
          to: [],
          auto: false,
          tasks: [
            {
              id: "w1",
              title: "W",
              member: "m",
              deps: [],
              reviewer: null,
              files: [{ path: "a.ts", write: true }],
            },
          ],
        }),
      ))._tag,
      "Success",
    );
    assert.strictEqual(
      (yield* Effect.exit(
        decodeDeskActionBody("post", {
          text: "t",
          to: [],
          auto: false,
          tasks: [
            {
              id: "w1",
              title: "W",
              member: "m",
              deps: [],
              reviewer: null,
              files: [{ path: "a.ts" }],
            },
          ],
        }),
      ))._tag,
      "Failure",
    );
    assert.strictEqual(
      (yield* Effect.exit(
        decodeDeskActionBody("assign", {
          taskId: "t",
          memberId: "m",
          deps: [],
          files: [{}],
          reviewer: null,
        }),
      ))._tag,
      "Failure",
    );
    assert.strictEqual(
      (yield* Effect.exit(
        decodeDeskActionBody("assign", {
          taskId: "t",
          memberId: "m",
          deps: [],
          files: [{ path: "a.md", write: false }],
          reviewer: null,
        }),
      ))._tag,
      "Success",
    );
    assert.strictEqual(
      (yield* Effect.exit(decodeDeskActionBody("approve", { taskId: "t", attempt: 1.5 })))._tag,
      "Failure",
    );
    assert.strictEqual(
      (yield* Effect.exit(
        decodeDeskActionBody("approve", {
          taskId: "t",
          attempt: 1,
          actionDigest: "d",
          planVersion: 1,
          expiresAt: 100,
        }),
      ))._tag,
      "Success",
    );
    assert.strictEqual(
      (yield* Effect.exit(decodeDeskActionBody("policy", { mode: "A" })))._tag,
      "Failure",
    );
    assert.strictEqual(
      (yield* Effect.exit(decodeDeskActionBody("policy", { mode: "B", level: 2 })))._tag,
      "Success",
    );
    assert.strictEqual((yield* Effect.exit(decodeDeskActionBody("stop", {})))._tag, "Success");
    assert.strictEqual(
      (yield* Effect.exit(decodeDeskActionBody("stop", { taskId: "t", attempt: 1 })))._tag,
      "Success",
    );
    assert.strictEqual((yield* Effect.exit(decodeDeskActionBody("resume", {})))._tag, "Success");
    assert.strictEqual(
      (yield* Effect.exit(
        decodeDeskActionBody("review", { taskId: "t", attempt: 1, accepted: "yes" }),
      ))._tag,
      "Failure",
    );
    assert.strictEqual(
      (yield* Effect.exit(
        decodeDeskActionBody("review", { taskId: "t", attempt: 1, accepted: true, opinion: "ok" }),
      ))._tag,
      "Success",
    );
  }),
);

test("C12 畸形 cursor 拒绝", () => {
  expect(decodeCursor({ projectId: "p", room: "r", after: 3 })).toEqual({
    projectId: "p",
    room: "r",
    after: 3,
  });
  expect(() => decodeCursorUnknown({ projectId: "p", room: "r" })).toThrow();
  expect(() => decodeCursorUnknown({ projectId: 1, room: "r", after: "x" })).toThrow();
});

test("C12 畸形 receipt 拒绝", () => {
  expect(decodeReceipt({ id: "r", revision: 2 })).toEqual({
    id: "r",
    revision: 2,
  });
  expect(() => decodeReceiptUnknown({ id: "r" })).toThrow();
  expect(() => decodeReceiptUnknown({ id: "r", revision: "two" })).toThrow();
});

test("C12 畸形 event 拒绝", () => {
  expect(
    decodeEvent({
      projectId: "p",
      room: "r",
      seq: 1,
      id: "e",
      kind: "delivery",
      body: { type: "delivery" },
    }),
  ).toEqual({
    projectId: "p",
    room: "r",
    seq: 1,
    id: "e",
    kind: "delivery",
    body: { type: "delivery" },
  });
  expect(() =>
    decodeEventUnknown({ projectId: "p", room: "r", seq: 1, id: "e", body: {} }),
  ).toThrow();
  expect(() =>
    decodeEventUnknown({ projectId: "p", room: "r", seq: "x", id: "e", kind: "k", body: {} }),
  ).toThrow();
});

it.effect("C12 未知 body 字段不进入解码结果", () =>
  Effect.gen(function* () {
    // A shadow identity field the client smuggles into a body is dropped by the per-action
    // schema, so authorization can never read it.
    const decoded = yield* decodeDeskActionBody("review", {
      taskId: "t",
      attempt: 1,
      accepted: true,
      opinion: "ok",
      actor: "ghost",
      reviewer: "ghost",
    } as never);
    expect(decoded).toEqual({ taskId: "t", attempt: 1, accepted: true, opinion: "ok" });
    expect("actor" in decoded).toBe(false);
    expect("reviewer" in decoded).toBe(false);
  }),
);

test("C12 DeskError 与 receipt 回环", () => {
  const error = decodeError({ code: "scope", message: "m" });
  expect(error).toEqual({ code: "scope", message: "m" });
  expect(() => decodeErrorUnknown({ code: 7 })).toThrow();
});
