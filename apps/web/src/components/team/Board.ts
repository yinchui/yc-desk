import type { DeskTaskSnapshot, Roster } from "@t3tools/contracts";

import type { DeskCandidate } from "./SetupView";

/**
 * C15 board core: one pure projection shared by the board, the conversation and the
 * member panel. Every consumer derives from the same `DeskTaskSnapshot` rows; the board
 * keeps no separate mutable copy, and a task update only replaces the stored row when
 * its revision is strictly higher.
 */

/** The five board columns in display order. */
export const BOARD_COLUMNS = ["waiting", "running", "review", "done", "attention"] as const;
export type BoardColumn = (typeof BOARD_COLUMNS)[number];

const COLUMN_RANK = new Map<BoardColumn, number>(BOARD_COLUMNS.map((name, index) => [name, index]));

/** C15 state→column mapping; unknown wire values land in attention, never dropped. */
export function column(state: string): BoardColumn {
  if (state === "accepted") return "done";
  if (state === "review") return "review";
  if (["running", "stopping", "claimed"].includes(state)) return "running";
  return ["queued", "blocked"].includes(state) ? "waiting" : "attention";
}

export function taskColumn(task: Pick<DeskTaskSnapshot, "state">): BoardColumn {
  return column(task.state);
}

/**
 * Merges incoming snapshot rows into the current list: per id only a strictly higher
 * revision replaces the stored row (a stale or equal-revision row is ignored), existing
 * rows keep their position and new tasks append in incoming order.
 */
export function mergeTaskSnapshots(
  current: ReadonlyArray<DeskTaskSnapshot>,
  incoming: ReadonlyArray<DeskTaskSnapshot>,
): DeskTaskSnapshot[] {
  const best = new Map<string, DeskTaskSnapshot>(current.map((task) => [task.id, task]));
  for (const task of incoming) {
    const stored = best.get(task.id);
    if (stored === undefined || task.revision > stored.revision) best.set(task.id, task);
  }
  const order = new Map<string, number>();
  current.forEach((task, index) => order.set(task.id, index));
  incoming.forEach((task, index) => {
    if (!order.has(task.id)) order.set(task.id, current.length + index);
  });
  return [...best.values()].sort((a, b) => (order.get(a.id) ?? 0) - (order.get(b.id) ?? 0));
}

/** Column order first, then a stable id order inside one column. */
export function sortTasksForBoard(tasks: ReadonlyArray<DeskTaskSnapshot>): DeskTaskSnapshot[] {
  return [...tasks].sort((a, b) => {
    const rankA = COLUMN_RANK.get(taskColumn(a)) ?? BOARD_COLUMNS.length;
    const rankB = COLUMN_RANK.get(taskColumn(b)) ?? BOARD_COLUMNS.length;
    if (rankA !== rankB) return rankA - rankB;
    return a.id < b.id ? -1 : a.id > b.id ? 1 : 0;
  });
}

// ── Action predicates (mirror the server's task-state gates) ────────────────────────────

/** The store reassigns only queued|failed|blocked tasks, and never while the room is paused. */
const REASSIGNABLE_TASK_STATES: ReadonlySet<string> = new Set(["queued", "failed", "blocked"]);
/** A retry is a same-member reassign: failed or blocked tasks only. */
const RETRYABLE_TASK_STATES: ReadonlySet<string> = new Set(["failed", "blocked"]);
/** Stop interrupts a claimed/running attempt or cancels a queued/blocked task. */
const STOPPABLE_TASK_STATES: ReadonlySet<string> = new Set([
  "claimed",
  "running",
  "queued",
  "blocked",
  "stopping",
]);

export function canReassignTask(task: Pick<DeskTaskSnapshot, "state">, paused: boolean): boolean {
  return !paused && REASSIGNABLE_TASK_STATES.has(task.state);
}

export function canRetryTask(task: Pick<DeskTaskSnapshot, "state">, paused: boolean): boolean {
  return !paused && RETRYABLE_TASK_STATES.has(task.state);
}

export function canStopTask(task: Pick<DeskTaskSnapshot, "state">, paused: boolean): boolean {
  return !paused && STOPPABLE_TASK_STATES.has(task.state);
}

export function canReviewTask(task: Pick<DeskTaskSnapshot, "state">, paused: boolean): boolean {
  return !paused && task.state === "review";
}

/** Approve is offered only for a queued/blocked task the snapshot marks as awaiting approval. */
export function canApproveTask(
  task: Pick<DeskTaskSnapshot, "state" | "approval">,
  paused: boolean,
): boolean {
  return !paused && (task.state === "queued" || task.state === "blocked") && task.approval != null;
}

/** A reassign target must be a different, confirmed roster member whose agent is ready. */
export function canAssignToMember(
  task: Pick<DeskTaskSnapshot, "member">,
  roster: Roster,
  candidates: ReadonlyArray<DeskCandidate>,
  memberId: string,
): boolean {
  if (memberId === task.member) return false;
  const member = roster.members.find((entry) => entry.id === memberId);
  if (member === undefined) return false;
  const candidate = candidates.find((entry) => entry.instanceId === member.instance);
  return candidate?.availability === "ready";
}

/**
 * DeskError codes that mean the client's task view is out of date: re-read the setup
 * snapshot instead of guessing (never bump a revision after one of these failures).
 */
const DESK_REFRESH_CODES: ReadonlySet<string> = new Set([
  "revision",
  "conflict",
  "stale",
  "state",
  "stopping",
  "member",
  "immutable",
  "policy",
]);

export function isDeskRefreshCode(code: string | null): boolean {
  return code !== null && DESK_REFRESH_CODES.has(code);
}

// ── Receipt projections (applied only after a successful receipt) ───────────────────────

/** Reassign/retry receipt: the store bumps the attempt, requeues and clears result fields. */
export function applyAssignReceipt(task: DeskTaskSnapshot, memberId: string): DeskTaskSnapshot {
  return {
    ...task,
    member: memberId,
    attempt: task.attempt + 1,
    state: "queued",
    artifact: null,
    error: null,
    revision: task.revision + 1,
  };
}

/** Stop receipt: active tasks show stopping; never-started tasks become failed/stopped. */
export function applyStopReceipt(task: DeskTaskSnapshot): DeskTaskSnapshot {
  if (task.state === "queued" || task.state === "blocked") {
    return {
      ...task,
      state: "failed",
      error: "stopped",
      revision: task.revision + 1,
    };
  }
  return { ...task, state: "stopping", revision: task.revision + 1 };
}

/** Review receipt: accept completes the task; reject requeues it on the next attempt. */
export function applyReviewReceipt(
  task: DeskTaskSnapshot,
  accepted: boolean,
  opinion: string,
): DeskTaskSnapshot {
  return accepted
    ? { ...task, state: "accepted", revision: task.revision + 1 }
    : {
        ...task,
        state: "queued",
        attempt: task.attempt + 1,
        error: opinion,
        revision: task.revision + 1,
      };
}
