import type { DeskTaskSnapshot, Roster } from "@t3tools/contracts";
import { expect, test } from "vite-plus/test";

import {
  applyAssignReceipt,
  applyReviewReceipt,
  applyStopReceipt,
  canAssignToMember,
  canApproveTask,
  canReassignTask,
  canRetryTask,
  canReviewTask,
  canStopTask,
  isDeskRefreshCode,
  column,
  mergeTaskSnapshots,
  sortTasksForBoard,
  taskColumn,
} from "./Board.ts";
import type { DeskCandidate } from "./SetupView.ts";

const deskTask = (
  overrides: Partial<DeskTaskSnapshot> & { readonly id: string },
): DeskTaskSnapshot => ({
  title: "t",
  member: "m1",
  deps: [],
  reviewer: null,
  files: [],
  state: "queued",
  attempt: 1,
  revision: 1,
  artifact: null,
  error: null,
  ...overrides,
});

const roster: Roster = {
  members: [
    {
      id: "m1",
      name: "Checker",
      role: "reviewer",
      prompt: "p",
      instance: "codex",
      model: "gpt-5.4",
      tools: [],
      level: 1,
    },
    {
      id: "m2",
      name: "Analyst",
      role: "analyst",
      prompt: "p",
      instance: "claudeAgent",
      model: "claude-sonnet",
      tools: [],
      level: 1,
    },
  ],
  leader: null,
};

const readyCandidate = (instanceId: string): DeskCandidate => ({
  instanceId,
  name: "provider",
  models: [],
  availability: "ready",
  diagnostic: null,
});

test("C15 看板和对话共用一份任务状态", () => {
  expect(column("stopping")).toBe("running");
  expect(column("accepted")).toBe("done");
  expect(column("uncertain")).toBe("attention");
  expect(column("review")).toBe("review");
});

test("C15 看板列映射覆盖全部规格状态", () => {
  expect(column("queued")).toBe("waiting");
  expect(column("blocked")).toBe("waiting");
  expect(column("claimed")).toBe("running");
  expect(column("running")).toBe("running");
  expect(column("stopping")).toBe("running");
  expect(column("review")).toBe("review");
  expect(column("accepted")).toBe("done");
  expect(column("failed")).toBe("attention");
  expect(column("uncertain")).toBe("attention");
  // Isolation provision missing and any unknown wire value stay visible, never dropped.
  expect(column("awaiting-isolation")).toBe("attention");
  expect(column("weird-future-state")).toBe("attention");
  expect(column("")).toBe("attention");
  expect(taskColumn(deskTask({ id: "t1", state: "failed" }))).toBe("attention");
});

test("C15 任务合并只接受更高 revision，低版本与过期事件被忽略", () => {
  const current = deskTask({
    id: "t1",
    title: "current",
    member: "m1",
    state: "running",
    attempt: 2,
    revision: 5,
    deps: ["t2"],
    error: "boom",
    artifact: "result.md",
  });
  const newer = deskTask({
    id: "t1",
    title: "current",
    member: "m2",
    state: "review",
    attempt: 2,
    revision: 6,
    deps: ["t2"],
    error: null,
    artifact: "result.md",
  });
  const stale = deskTask({ id: "t1", state: "failed", revision: 4 });
  // Higher revision replaces; equal keeps the stored value; lower/stale is ignored.
  expect(mergeTaskSnapshots([current], [stale, newer])).toEqual([newer]);
  expect(mergeTaskSnapshots([newer], [current])).toEqual([newer]);
  expect(mergeTaskSnapshots([current], [{ ...current }])).toEqual([current]);
});

test("C15 任务合并按行替换：更高 revision 的完整行胜出，新任务按序追加", () => {
  const existing = deskTask({
    id: "t1",
    title: "keep me",
    member: "m2",
    deps: ["t3"],
    state: "failed",
    attempt: 4,
    revision: 9,
    error: "units wrong",
    artifact: "draft.md",
    reviewer: "m1",
  });
  const newerSameId = deskTask({
    id: "t1",
    title: "fresh title",
    member: "m1",
    deps: [],
    state: "queued",
    attempt: 5,
    revision: 10,
    error: null,
    artifact: null,
    reviewer: null,
  });
  const fresh = deskTask({ id: "t2", title: "new task", revision: 2 });
  // The server's newer row replaces wholesale; the old row's concrete fields do not leak in.
  const merged = mergeTaskSnapshots([existing], [newerSameId, fresh]);
  expect(merged[0]).toEqual(newerSameId);
  expect(merged[1]).toEqual(fresh);
  // A stale row (revision 9) can never clobber the stored concrete fields either.
  const staleCarry = mergeTaskSnapshots([newerSameId], [existing]);
  expect(staleCarry[0]).toEqual(newerSameId);
});

test("C15 看板排序：列顺序 waiting→running→review→done→attention，同列按任务 ID 稳定", () => {
  const tasks = [
    deskTask({ id: "a", state: "accepted" }),
    deskTask({ id: "b", state: "review" }),
    deskTask({ id: "c", state: "queued" }),
    deskTask({ id: "d", state: "running" }),
    deskTask({ id: "e", state: "failed" }),
    deskTask({ id: "f", state: "blocked" }),
  ];
  expect(sortTasksForBoard(tasks).map((task) => task.id)).toEqual(["c", "f", "d", "b", "a", "e"]);
});

test("C15 动作有效性谓词与任务状态、暂停标记绑定", () => {
  const queued = deskTask({ id: "t1", state: "queued" });
  const failed = deskTask({ id: "t2", state: "failed", error: "boom" });
  const blocked = deskTask({ id: "t3", state: "blocked" });
  const claimed = deskTask({ id: "t4", state: "claimed" });
  const running = deskTask({ id: "t5", state: "running" });
  const review = deskTask({ id: "t6", state: "review" });
  const accepted = deskTask({ id: "t7", state: "accepted" });

  // Reassign (member change) is a queued|failed|blocked action; retry covers failed|blocked.
  expect(canReassignTask(queued, false)).toBe(true);
  expect(canReassignTask(failed, false)).toBe(true);
  expect(canReassignTask(blocked, false)).toBe(true);
  expect(canReassignTask(running, false)).toBe(false);
  expect(canReassignTask(review, false)).toBe(false);
  expect(canRetryTask(failed, false)).toBe(true);
  expect(canRetryTask(blocked, false)).toBe(true);
  expect(canRetryTask(queued, false)).toBe(false);
  expect(canRetryTask(accepted, false)).toBe(false);

  // Stop targets the active attempt only; review gates accept/reject.
  expect(canStopTask(claimed, false)).toBe(true);
  expect(canStopTask(running, false)).toBe(true);
  expect(canStopTask(queued, false)).toBe(true);
  expect(canStopTask(blocked, false)).toBe(true);
  expect(canStopTask(deskTask({ id: "t-stopping", state: "stopping" }), false)).toBe(true);
  expect(canStopTask(review, false)).toBe(false);
  expect(canReviewTask(review, false)).toBe(true);
  expect(canReviewTask(queued, false)).toBe(false);

  // A paused room disables every task action.
  expect(canReassignTask(queued, true)).toBe(false);
  expect(canRetryTask(failed, true)).toBe(false);
  expect(canStopTask(running, true)).toBe(false);
  expect(canReviewTask(review, true)).toBe(false);
});

test("C15 改派目标只能是同房间名单内的其他可用成员", () => {
  const task = deskTask({ id: "t1", member: "m1", state: "failed" });
  const candidates = [readyCandidate("codex"), readyCandidate("claudeAgent")];
  // Same owner is a no-op; roster membership and provider readiness gate the pick.
  expect(canAssignToMember(task, roster, candidates, "m2")).toBe(true);
  expect(canAssignToMember(task, roster, candidates, "m1")).toBe(false);
  expect(canAssignToMember(task, roster, candidates, "ghost")).toBe(false);
  expect(canAssignToMember(task, roster, [readyCandidate("codex")], "m2")).toBe(false);
  expect(
    canAssignToMember(
      task,
      roster,
      [readyCandidate("codex"), { ...readyCandidate("claudeAgent"), availability: "login" }],
      "m2",
    ),
  ).toBe(false);
});

test("C15 审批只对快照标出的待批任务可用", () => {
  const approval = { actionDigest: "t1:1", planVersion: 1, expiresAt: 600_000 };
  const queued = deskTask({ id: "t1", state: "queued" });
  expect(canApproveTask({ ...queued, approval }, false)).toBe(true);
  // No snapshot approval, a stale null, a wrong state or a paused room: no approve entry.
  expect(canApproveTask(queued, false)).toBe(false);
  expect(canApproveTask({ ...queued, approval: null }, false)).toBe(false);
  expect(canApproveTask({ ...deskTask({ id: "t2", state: "review" }), approval }, false)).toBe(
    false,
  );
  expect(canApproveTask({ ...queued, approval }, true)).toBe(false);
});

test("C15 刷新码：任务视图过期的失败都要重读快照", () => {
  for (const code of [
    "revision",
    "conflict",
    "stale",
    "state",
    "stopping",
    "member",
    "immutable",
    "policy",
  ]) {
    expect(isDeskRefreshCode(code)).toBe(true);
  }
  expect(isDeskRefreshCode("internal")).toBe(false);
  expect(isDeskRefreshCode("pending")).toBe(false);
  expect(isDeskRefreshCode(null)).toBe(false);
});

test("C15 收据后投影：改派、停止、验收与退回都推进 revision 且绑定同一任务与尝试", () => {
  const task = deskTask({ id: "t1", member: "m1", state: "failed", attempt: 3, revision: 7 });

  const assigned = applyAssignReceipt(task, "m2");
  expect(assigned).toEqual({
    ...task,
    member: "m2",
    attempt: 4,
    state: "queued",
    artifact: null,
    error: null,
    revision: 8,
  });

  const stopped = applyStopReceipt(deskTask({ id: "t1", state: "running", revision: 4 }));
  expect(stopped.state).toBe("stopping");
  expect(stopped.revision).toBe(5);
  expect(stopped.attempt).toBe(1);

  const cancelled = applyStopReceipt(deskTask({ id: "t2", state: "queued", revision: 2 }));
  expect(cancelled.state).toBe("failed");
  expect(cancelled.error).toBe("stopped");
  expect(cancelled.revision).toBe(3);

  const accepted = applyReviewReceipt(
    deskTask({ id: "t1", state: "review", attempt: 2, revision: 3 }),
    true,
    "good",
  );
  expect(accepted.state).toBe("accepted");
  expect(accepted.revision).toBe(4);
  expect(accepted.attempt).toBe(2);

  // Reject returns the task to queued with the next attempt and the opinion as its error.
  const rejected = applyReviewReceipt(
    deskTask({ id: "t1", state: "review", attempt: 2, revision: 3 }),
    false,
    "units wrong",
  );
  expect(rejected.state).toBe("queued");
  expect(rejected.attempt).toBe(3);
  expect(rejected.error).toBe("units wrong");
  expect(rejected.revision).toBe(4);
});
