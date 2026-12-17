import type { DeskEvent, DeskTaskSnapshot } from "@t3tools/contracts";
import { expect, test } from "vite-plus/test";

import {
  appendDeskEvents,
  deskTimelineRows,
  isPrivateToolLogEvent,
  mergeEvents,
  mergeRunDeltas,
  type DeskEventLog,
  type DeskMessageRow,
} from "./Timeline.ts";

test("C14 群聊时间线、路由和权限控制", () => {
  const a = { id: "a", seq: 3 };
  const b = { id: "b", seq: 7 };
  expect(mergeEvents([b], [a, b])).toEqual([a, b]);
});

test("C14 mergeEvents 按 id 去重，后者胜出，按 seq 升序稳定排序", () => {
  const first = { id: "a", seq: 3, text: "old" };
  const second = { id: "a", seq: 5, text: "new" };
  const other = { id: "b", seq: 7, text: "keep" };
  expect(mergeEvents([first], [second, other])).toEqual([second, other]);
  // Reconnecting replays the same window: no duplicates appear.
  expect(mergeEvents([second, other], [first, second, other])).toEqual([second, other]);
});

test("C14 同一 id 不同 seq 以最新为准，断线重连重放窗口去重且顺序稳定", () => {
  const a1 = { id: "a", seq: 2 };
  const b = { id: "b", seq: 4 };
  const a2 = { id: "a", seq: 9 };
  // The replay window (a1, b) overlaps the retained log (a1); the live batch carries a2.
  const merged = mergeEvents([a1, b], [a1, a2]);
  expect(merged).toEqual([b, a2]);
  // Equal seq keeps the concatenation order (stable sort): [a, b] input order holds.
  const c = { id: "c", seq: 1 };
  const d = { id: "d", seq: 1 };
  expect(mergeEvents([c], [d])).toEqual([c, d]);
});

const deskEvent = (overrides: Partial<DeskEvent> & { readonly id: string }): DeskEvent => ({
  projectId: "p",
  room: "main",
  seq: 1,
  kind: "event",
  body: {},
  ...overrides,
});

const deskTask = (
  overrides: Partial<DeskTaskSnapshot> & { readonly id: string },
): DeskTaskSnapshot => ({
  title: "t",
  member: "m1",
  deps: [],
  reviewer: null,
  files: [],
  state: "running",
  attempt: 2,
  revision: 3,
  artifact: null,
  error: null,
  ...overrides,
});

test("C14 appendDeskEvents 补齐缺口、去重重放并封顶旧事件", () => {
  const log: DeskEventLog = {
    events: [deskEvent({ id: "e1", seq: 1 }), deskEvent({ id: "e3", seq: 3 })],
    lastSeq: 3,
  };
  const filled = appendDeskEvents(log, [deskEvent({ id: "e2", seq: 2 })]);
  expect(filled.events.map((event) => event.id)).toEqual(["e1", "e2", "e3"]);
  expect(filled.lastSeq).toBe(3);
  // Replaying the same window changes nothing.
  const replayed = appendDeskEvents(filled, [deskEvent({ id: "e2", seq: 2 })]);
  expect(replayed.events).toEqual(filled.events);
  // The cap drops the oldest rows while the cursor keeps the high water.
  const capped = appendDeskEvents(
    { events: [deskEvent({ id: "e1", seq: 1 })], lastSeq: 1 },
    [deskEvent({ id: "e2", seq: 2 }), deskEvent({ id: "e3", seq: 3 })],
    2,
  );
  expect(capped.events.map((event) => event.id)).toEqual(["e2", "e3"]);
  expect(capped.lastSeq).toBe(3);
});

test("C14 投影：用户投递渲染为本人，成员交接保留收发双方与路由原因", () => {
  const events: readonly DeskEvent[] = [
    deskEvent({
      id: "post:req-1",
      seq: 2,
      kind: "delivery",
      body: {
        type: "delivery",
        message: "post:req-1",
        text: "Check the units",
        projectId: "p",
        modelSelection: { instanceId: "i", model: "mo" },
        createdBy: "user",
        creationSource: "web",
      },
    }),
    deskEvent({
      id: "handoff:h1",
      seq: 4,
      kind: "handoff",
      body: {
        type: "handoff",
        kind: "mention",
        target: "m1",
        sender: "m2",
        text: "q",
        replyTo: null,
        depth: 0,
      },
    }),
    deskEvent({
      id: "deliver:h1",
      seq: 5,
      kind: "delivery",
      body: {
        type: "delivery",
        message: "deliver:h1",
        text: "q",
        projectId: "p",
        modelSelection: { instanceId: "i", model: "mo" },
        createdBy: "agent",
        creationSource: "web",
      },
    }),
  ];
  const rows = deskTimelineRows(events, []);
  expect(rows).toEqual([
    expect.objectContaining({
      kind: "message",
      eventId: "post:req-1",
      sender: "you",
      text: "Check the units",
    }),
    expect.objectContaining({
      kind: "handoff",
      eventId: "handoff:h1",
      senderId: "m2",
      targetId: "m1",
      text: "q",
      reason: "mention",
    }),
  ]);
  // The handoff delivery folded into its handoff row: exactly two rows.
  expect(rows).toHaveLength(2);
});

test("C14 投影：任务投递解析成员、状态与成果，事件 id 各自保留", () => {
  const events: readonly DeskEvent[] = [
    deskEvent({
      id: "task:t1",
      seq: 3,
      kind: "delivery",
      body: {
        type: "delivery",
        message: "task:t1",
        text: "do the analysis",
        projectId: "p",
        modelSelection: { instanceId: "i", model: "mo" },
        createdBy: "user",
        creationSource: "web",
        run: "run-1",
      },
    }),
  ];
  const rows = deskTimelineRows(events, [
    deskTask({ id: "t1", member: "m1", state: "review", artifact: "chart.png" }),
  ]);
  expect(rows).toEqual([
    expect.objectContaining({
      kind: "message",
      eventId: "task:t1",
      sender: { memberId: "m1" },
      route: "task",
      taskId: "t1",
      taskState: "review",
      artifact: "chart.png",
      run: "run-1",
    }),
  ]);
});

test("C14 投影：通知、审批与私有工具日志行", () => {
  const events: readonly DeskEvent[] = [
    deskEvent({ id: "pause", seq: 1, kind: "pause", body: { type: "pause" } }),
    deskEvent({
      id: "summary:1",
      seq: 2,
      kind: "summary",
      body: { type: "summary", accepted: ["t1"] },
    }),
    deskEvent({
      id: "assign:t1:2",
      seq: 3,
      kind: "assign",
      body: { type: "assign", taskId: "t1", from: "m1", to: "m2", attempt: 2 },
    }),
    deskEvent({
      id: "thread-archive:m1:t",
      seq: 4,
      kind: "thread-archived",
      body: { type: "thread-archived", member: "m1", thread: "t", replacedBy: "u" },
    }),
    deskEvent({
      id: "approve:t1:1:dg:1:2:0",
      seq: 5,
      kind: "approve",
      body: {
        taskId: "t1",
        attempt: 1,
        actionDigest: "dg",
        planVersion: 1,
        policyVersion: 2,
        expiresAt: 0,
      },
    }),
    deskEvent({
      id: "tool:m1",
      seq: 6,
      kind: "tool-log",
      body: { type: "tool-log", member: "m1", text: "secret" },
    }),
  ];
  const rows = deskTimelineRows(events, []);
  expect(rows.map((row) => row.kind)).toEqual([
    "notice",
    "notice",
    "notice",
    "notice",
    "notice",
    "tool-log",
  ]);
  expect(isPrivateToolLogEvent(events[5]!)).toBe(true);
  expect(isPrivateToolLogEvent(events[0]!)).toBe(false);
});

test("C14 相同 runId 的增量合并到同一条消息，原始事件 id 保持独立可寻址", () => {
  const base: DeskMessageRow = {
    kind: "message",
    seq: 1,
    eventId: "delta-1",
    eventIds: ["delta-1"],
    sender: { memberId: "m1" } as const,
    text: "first",
    replyTo: null,
    route: null,
    taskId: null,
    taskState: null,
    artifact: null,
    run: "run-9",
  };
  const delta = {
    ...base,
    seq: 3,
    eventId: "delta-2",
    eventIds: ["delta-2"],
    text: "second",
  };
  const other = {
    ...base,
    eventId: "delta-3",
    eventIds: ["delta-3"],
    run: "run-10",
    text: "other",
  };
  const merged = mergeRunDeltas([base, delta, other]);
  expect(merged).toEqual([
    expect.objectContaining({
      eventId: "delta-1",
      eventIds: ["delta-1", "delta-2"],
      text: "first\nsecond",
      run: "run-9",
    }),
    expect.objectContaining({ eventId: "delta-3", text: "other" }),
  ]);
});

test("YC Desk 发送后等待中的用户消息事件立即投影为 You 消息", () => {
  const rows = deskTimelineRows(
    [
      deskEvent({
        id: "post:req-1",
        seq: 4,
        kind: "event",
        body: {
          type: "post",
          message: "post:req-1",
          text: "我需要一份实验方案",
          createdBy: "user",
        },
      }),
    ],
    [],
  );
  expect(rows).toEqual([
    {
      kind: "message",
      seq: 4,
      eventId: "post:req-1",
      eventIds: ["post:req-1"],
      sender: "you",
      text: "我需要一份实验方案",
      replyTo: null,
      route: null,
      taskId: null,
      taskState: null,
      artifact: null,
      run: null,
    },
  ]);
});

test("projects a completed run as a reply from the actual team member", () => {
  const rows = deskTimelineRows(
    [
      deskEvent({
        id: "reply:r",
        seq: 4,
        kind: "reply",
        body: { type: "reply", member: "m1", run: "r", text: "final" },
      }),
    ],
    [],
  );
  expect(rows).toMatchObject([{ sender: { memberId: "m1" }, text: "final", run: "r" }]);
});
