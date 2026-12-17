import {
  CircleAlertIcon,
  CircleCheckIcon,
  ClockIcon,
  PauseIcon,
  PlayIcon,
  TriangleAlertIcon,
} from "lucide-react";
import { T, useGT } from "gt-react";
import { useRef, useState } from "react";

import type {
  DeskAction,
  DeskCommand,
  DeskPolicySnapshot,
  DeskTaskSnapshot,
  Roster,
} from "@t3tools/contracts";
import { Button } from "~/components/ui/button";
import { Textarea } from "~/components/ui/textarea";
import { cn } from "~/lib/utils";

import {
  applyAssignReceipt,
  applyReviewReceipt,
  applyStopReceipt,
  BOARD_COLUMNS,
  canAssignToMember,
  canApproveTask,
  canReassignTask,
  canRetryTask,
  canReviewTask,
  canStopTask,
  isDeskRefreshCode,
  sortTasksForBoard,
  taskColumn,
  type BoardColumn,
} from "./Board";
import { newDeskRequestId, type DeskCandidate, type DeskCommandOutcome } from "./SetupView";
import { rosterMember } from "./Timeline";

export type TaskBoardProps = {
  readonly roster: Roster;
  readonly candidates: ReadonlyArray<DeskCandidate>;
  readonly tasks: ReadonlyArray<DeskTaskSnapshot>;
  readonly paused: boolean;
  readonly policy: DeskPolicySnapshot;
  /** Runs one desk command; every action binds the task id and its current attempt. */
  readonly deskRun: (
    action: DeskAction,
    body: DeskCommand["body"],
    requestId: string,
  ) => Promise<DeskCommandOutcome>;
  /** Applies one projected task after a successful receipt (higher revision only). */
  readonly onTaskUpdated: (task: DeskTaskSnapshot) => void;
  /** A version conflict: re-read the desk.setup snapshot while keeping the selection. */
  readonly onConflict: (taskId: string | null) => void;
  /** Mirrors the room pause marker after a successful pause/resume receipt. */
  readonly onPausedChanged: (paused: boolean) => void;
};

function taskStateLabel(state: string) {
  switch (state) {
    case "queued":
      return <T>Queued</T>;
    case "claimed":
      return <T>Claimed</T>;
    case "running":
      return <T>Running</T>;
    case "stopping":
      return <T>Stopping</T>;
    case "review":
      return <T>Needs review</T>;
    case "accepted":
      return <T>Accepted</T>;
    case "failed":
      return <T>Failed</T>;
    case "blocked":
      return <T>Blocked</T>;
    default:
      return state;
  }
}

function columnIcon(columnName: BoardColumn) {
  switch (columnName) {
    case "waiting":
      return <ClockIcon className="size-3.5 shrink-0" aria-hidden="true" />;
    case "running":
      return <PlayIcon className="size-3.5 shrink-0" aria-hidden="true" />;
    case "review":
      return <CircleAlertIcon className="size-3.5 shrink-0" aria-hidden="true" />;
    case "done":
      return <CircleCheckIcon className="size-3.5 shrink-0" aria-hidden="true" />;
    case "attention":
      return <TriangleAlertIcon className="size-3.5 shrink-0" aria-hidden="true" />;
  }
}

function columnLabel(columnName: BoardColumn) {
  switch (columnName) {
    case "waiting":
      return <T>Waiting</T>;
    case "running":
      return <T>Running</T>;
    case "review":
      return <T>Review</T>;
    case "done":
      return <T>Done</T>;
    case "attention":
      return <T>Attention</T>;
  }
}

/**
 * C15 task board: the same `DeskTaskSnapshot` rows the conversation and member panel
 * read, projected into five columns. There is no separate task copy here — every
 * successful action updates the shared store through `onTaskUpdated`, and every
 * version conflict re-reads the setup snapshot through `onConflict`.
 */
export default function TaskBoard(props: TaskBoardProps) {
  const gt = useGT();
  const [selectedTaskId, setSelectedTaskId] = useState<string | null>(null);
  const [busyAction, setBusyAction] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [opinion, setOpinion] = useState("");
  // Synchronous in-flight latch: a double click must not submit the same action twice.
  const busyRef = useRef(false);

  const tasks = sortTasksForBoard(props.tasks);
  const titleById = new Map(tasks.map((task) => [task.id, task.title]));

  const runAction = async (
    key: string,
    taskId: string | null,
    action: DeskAction,
    body: DeskCommand["body"],
  ): Promise<DeskCommandOutcome | null> => {
    if (busyRef.current) return null;
    busyRef.current = true;
    setBusyAction(key);
    setError(null);
    const outcome = await props.deskRun(action, body, newDeskRequestId());
    busyRef.current = false;
    setBusyAction(null);
    if (!outcome.ok) {
      // Any out-of-date failure re-reads the snapshot: the board keeps the selection, the
      // fresh task rows re-derive the legal actions, and the user retries on new data.
      if (isDeskRefreshCode(outcome.code)) props.onConflict(taskId);
      setError(outcome.message);
      return null;
    }
    return outcome;
  };

  const assignMember = async (task: DeskTaskSnapshot, memberId: string) => {
    const outcome = await runAction(`assign:${task.id}`, task.id, "assign", {
      taskId: task.id,
      memberId,
      deps: [...task.deps],
      files: task.files.map((claim) => ({ path: claim.path, write: claim.write })),
      reviewer: task.reviewer,
    });
    if (outcome !== null) {
      props.onTaskUpdated(applyAssignReceipt(task, memberId));
      // The server re-evaluates the queue; the refresh shows the claim/start truth.
      props.onConflict(task.id);
    }
  };

  const stopTask = async (task: DeskTaskSnapshot) => {
    const outcome = await runAction(`stop:${task.id}`, task.id, "stop", {
      taskId: task.id,
      attempt: task.attempt,
    });
    if (outcome !== null) {
      // A stopping task may finalize to failed on the server; let the snapshot carry the truth.
      if (task.state !== "stopping") props.onTaskUpdated(applyStopReceipt(task));
      props.onConflict(task.id);
    }
  };

  const approveTask = async (task: DeskTaskSnapshot) => {
    const approval = task.approval ?? null;
    if (approval === null) return;
    const outcome = await runAction(`approve:${task.id}`, task.id, "approve", {
      taskId: task.id,
      attempt: task.attempt,
      actionDigest: approval.actionDigest,
      planVersion: approval.planVersion,
      expiresAt: approval.expiresAt,
    });
    // The receipt only records the approval; the snapshot refresh shows the task run.
    if (outcome !== null) props.onConflict(task.id);
  };

  const reviewTask = async (task: DeskTaskSnapshot, accepted: boolean) => {
    const reviewOpinion = opinion.trim();
    const outcome = await runAction(`review:${task.id}`, task.id, "review", {
      taskId: task.id,
      attempt: task.attempt,
      accepted,
      opinion: reviewOpinion,
    });
    if (outcome !== null) {
      props.onTaskUpdated(applyReviewReceipt(task, accepted, reviewOpinion));
      props.onConflict(task.id);
    }
  };

  const pauseTeam = async () => {
    const outcome = await runAction("pause", null, "stop", {});
    if (outcome !== null) {
      props.onPausedChanged(true);
      props.onConflict(null);
    }
  };

  const resumeTeam = async () => {
    const outcome = await runAction("resume", null, "resume", {});
    if (outcome !== null) {
      props.onPausedChanged(false);
      props.onConflict(null);
    }
  };

  const tasksOf = (columnName: BoardColumn) =>
    tasks.filter((task) => taskColumn(task) === columnName);

  return (
    <div
      role="group"
      aria-label={gt`Task board`}
      className="flex min-h-0 flex-1 flex-col gap-3 overflow-hidden px-6 py-4"
    >
      <div className="flex flex-wrap items-center justify-between gap-2">
        <p className="flex flex-wrap items-center gap-2 text-xs text-muted-foreground">
          {props.paused ? (
            <span role="status" className="flex items-center gap-1.5">
              <PauseIcon className="size-3.5 shrink-0" aria-hidden="true" />
              <T>Team paused</T>
            </span>
          ) : null}
          <span>
            {props.policy.mode === "B" ? <T>Mode B · full autonomy</T> : <T>Mode C · level</T>}
            {props.policy.mode === "C" ? ` ${props.policy.level}` : null}
          </span>
          {props.policy.mode === "C" &&
          props.roster.members.some(
            (member) => Math.min(member.level, props.policy.level) === 1,
          ) ? (
            <span>
              <T>Member write actions await your approval.</T>
            </span>
          ) : null}
        </p>
        <div className="flex items-center gap-2">
          {props.paused ? (
            <Button
              variant="outline"
              size="sm"
              aria-label={gt`Resume team`}
              disabled={busyAction !== null}
              onClick={() => void resumeTeam()}
            >
              <PlayIcon className="size-3.5" aria-hidden="true" />
              <T>Resume team</T>
            </Button>
          ) : (
            <Button
              variant="outline"
              size="sm"
              aria-label={gt`Pause team`}
              disabled={busyAction !== null}
              onClick={() => void pauseTeam()}
            >
              <PauseIcon className="size-3.5" aria-hidden="true" />
              <T>Pause team</T>
            </Button>
          )}
        </div>
      </div>

      {error === null ? null : (
        <p
          role="alert"
          className="rounded-xl border border-border bg-card px-3 py-2 text-sm text-destructive"
        >
          {error}
        </p>
      )}

      {tasks.length === 0 ? (
        <p className="text-sm text-muted-foreground">
          <T>No tasks yet.</T>
        </p>
      ) : (
        <div className="flex min-h-0 flex-1 gap-3 overflow-x-auto pb-2">
          {BOARD_COLUMNS.map((columnName) => (
            <section
              key={columnName}
              data-task-column={columnName}
              aria-labelledby={`board-column-${columnName}`}
              className="flex min-w-52 flex-1 flex-col gap-2 rounded-2xl border border-border bg-card/60 p-2"
            >
              <h3
                id={`board-column-${columnName}`}
                className="flex items-center justify-between gap-2 px-1.5 pt-0.5 text-xs font-medium text-muted-foreground"
              >
                <span className="flex items-center gap-1.5">
                  {columnIcon(columnName)}
                  {columnLabel(columnName)}
                </span>
                <span>{tasksOf(columnName).length}</span>
              </h3>
              <div className="flex min-h-0 flex-col gap-2 overflow-y-auto">
                {tasksOf(columnName).map((task) => (
                  <div
                    key={task.id}
                    data-task-card={task.id}
                    className={cn(
                      "rounded-xl border border-border bg-background/80",
                      selectedTaskId === task.id && "border-ring ring-1 ring-ring",
                    )}
                  >
                    <button
                      type="button"
                      aria-pressed={selectedTaskId === task.id}
                      onClick={() => setSelectedTaskId(selectedTaskId === task.id ? null : task.id)}
                      className="flex w-full flex-col gap-1 rounded-xl p-3 text-left hover:bg-accent/50 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring"
                    >
                      <span className="flex items-start justify-between gap-2">
                        <span className="min-w-0">
                          <span className="block truncate text-sm font-medium text-foreground">
                            {task.title}
                          </span>
                          <span className="block truncate text-xs text-muted-foreground">
                            {task.id}
                          </span>
                        </span>
                        <span className="flex shrink-0 items-center gap-1.5 text-xs text-muted-foreground">
                          <span className="size-1.5 rounded-full bg-current" aria-hidden="true" />
                          {taskStateLabel(task.state)}
                        </span>
                      </span>
                      {task.approval == null ? null : (
                        <span className="flex items-center gap-1 text-xs text-muted-foreground">
                          <CircleAlertIcon className="size-3 shrink-0" aria-hidden="true" />
                          <T>Awaiting approval</T>
                        </span>
                      )}
                      <span className="flex items-center gap-1 text-xs text-muted-foreground">
                        <span>
                          <T>Owner</T>
                        </span>
                        <span className="truncate">
                          {rosterMember(props.roster, task.member)?.name ?? task.member}
                        </span>
                      </span>
                      <span className="flex items-center gap-1 text-xs text-muted-foreground">
                        <span>
                          <T>Attempt</T>
                        </span>
                        <span>{task.attempt}</span>
                      </span>
                      {task.deps.length === 0 ? null : (
                        <span className="flex items-center gap-1 text-xs text-muted-foreground">
                          <span>
                            <T>Depends on</T>
                          </span>
                          <span className="truncate">
                            {task.deps.map((dep) => titleById.get(dep) ?? dep).join(", ")}
                          </span>
                        </span>
                      )}
                      {task.error === null || task.error === "" ? null : (
                        <span className="break-words text-xs text-destructive">{task.error}</span>
                      )}
                      {task.artifact === null ? null : (
                        <span className="flex items-center gap-1 text-xs text-muted-foreground">
                          <span>
                            <T>Result</T>
                          </span>
                          <span className="truncate">{task.artifact}</span>
                        </span>
                      )}
                    </button>
                    {selectedTaskId !== task.id ? null : (
                      <div className="flex flex-col gap-2 border-t border-border p-3 pt-2">
                        {canApproveTask(task, props.paused) ? (
                          <Button
                            variant="outline"
                            size="sm"
                            aria-label={gt`Approve task`}
                            disabled={busyAction !== null}
                            onClick={() => void approveTask(task)}
                          >
                            <T>Approve task</T>
                          </Button>
                        ) : null}
                        {canStopTask(task, props.paused) ? (
                          <Button
                            variant="outline"
                            size="sm"
                            aria-label={gt`Stop task`}
                            disabled={busyAction !== null}
                            onClick={() => void stopTask(task)}
                          >
                            <T>Stop task</T>
                          </Button>
                        ) : null}
                        {canReviewTask(task, props.paused) ? (
                          <div className="flex flex-col gap-2">
                            <Textarea
                              aria-label={gt`Opinion`}
                              placeholder={gt`Review opinion (optional)`}
                              value={opinion}
                              onChange={(event) => setOpinion(event.target.value)}
                            />
                            <div className="flex items-center gap-2">
                              <Button
                                variant="outline"
                                size="sm"
                                aria-label={gt`Accept task`}
                                disabled={busyAction !== null}
                                onClick={() => void reviewTask(task, true)}
                              >
                                <T>Accept task</T>
                              </Button>
                              <Button
                                variant="outline"
                                size="sm"
                                aria-label={gt`Reject task`}
                                disabled={busyAction !== null}
                                onClick={() => void reviewTask(task, false)}
                              >
                                <T>Reject task</T>
                              </Button>
                            </div>
                          </div>
                        ) : null}
                        {canRetryTask(task, props.paused) ? (
                          <Button
                            variant="outline"
                            size="sm"
                            aria-label={gt`Retry task`}
                            disabled={busyAction !== null}
                            onClick={() => void assignMember(task, task.member)}
                          >
                            <T>Retry task</T>
                          </Button>
                        ) : null}
                        {canReassignTask(task, props.paused) ? (
                          <div
                            role="group"
                            aria-label={gt`Reassign task`}
                            className="flex flex-wrap gap-1.5"
                          >
                            {props.roster.members.map((member) => {
                              const assignable = canAssignToMember(
                                task,
                                props.roster,
                                props.candidates,
                                member.id,
                              );
                              return (
                                <Button
                                  key={member.id}
                                  variant="outline"
                                  size="sm"
                                  disabled={busyAction !== null || !assignable}
                                  aria-disabled={busyAction !== null || !assignable}
                                  aria-label={gt`Assign to ${member.name}`}
                                  onClick={() => void assignMember(task, member.id)}
                                >
                                  {member.name}
                                </Button>
                              );
                            })}
                          </div>
                        ) : null}
                      </div>
                    )}
                  </div>
                ))}
              </div>
            </section>
          ))}
        </div>
      )}
    </div>
  );
}
