import {
  AtSignIcon,
  BotIcon,
  PanelLeftCloseIcon,
  PanelLeftIcon,
  PauseIcon,
  PlayIcon,
  UsersIcon,
  XIcon,
} from "lucide-react";
import { T, useGT } from "gt-react";
import { useEffect, useRef, useState } from "react";

import type {
  DeskAction,
  DeskCommand,
  DeskPolicySnapshot,
  DeskTaskSnapshot,
  EnvironmentId,
  ProjectId,
  Roster,
} from "@t3tools/contracts";
import { Button } from "~/components/ui/button";
import { Textarea } from "~/components/ui/textarea";
import { cn } from "~/lib/utils";
import type { serverEnvironment } from "~/state/server";

import {
  newDeskRequestId,
  teamWorkspaceKey,
  useTeamWorkspaceStore,
  type DeskCandidate,
  type DeskCandidateAvailability,
  type DeskCommandOutcome,
  type PendingOriginalMessage,
} from "./SetupView";
import { applyStopReceipt, isDeskRefreshCode, mergeTaskSnapshots } from "./Board";
import TeamConversation from "./TeamConversation";
import TaskBoard from "./TaskBoard";

export type TeamShellProps = {
  readonly environmentId: EnvironmentId;
  readonly projectId: ProjectId;
  readonly projectTitle: string | null;
  readonly room: string;
  /** The decoded, confirmed roster snapshot; every member display resolves against it. */
  readonly roster: Roster;
  readonly candidates: ReadonlyArray<DeskCandidate>;
  /** The live DeskEvent stream for this workspace room, as the C12 subscription family. */
  readonly deskEventsAtom: typeof serverEnvironment.deskEvents;
  /** The room's task snapshot: the stop controls read id/attempt from it. */
  readonly tasks: ReadonlyArray<DeskTaskSnapshot>;
  /** The current authorization scope; changes apply only after a successful receipt. */
  readonly policy: DeskPolicySnapshot;
  readonly paused: boolean;
  /** The confirmed parked request still awaiting its (idempotent) delivery command. */
  readonly deliveryPending: PendingOriginalMessage | null;
  readonly deliveryError: string | null;
  /** Forces one more delivery attempt after a failure. */
  readonly onRetryDelivery: () => void;
  /**
   * Runs one desk command for this workspace room with an explicit idempotent requestId.
   * Every control (post, policy, stop, resume, choose) goes through this one runner.
   */
  readonly deskRun: (
    action: DeskAction,
    body: DeskCommand["body"],
    requestId: string,
  ) => Promise<DeskCommandOutcome>;
  readonly onReconfigure: () => void;
  /** Re-reads the desk.setup snapshot after a task version conflict on the board. */
  readonly onRefreshTasks: () => void;
};

const ACTIVE_TASK_STATES: ReadonlySet<string> = new Set(["claimed", "running", "stopping"]);

function availabilityIcon(availability: DeskCandidateAvailability) {
  switch (availability) {
    case "ready":
      return <UsersIcon className="size-3.5" aria-hidden="true" />;
    default:
      return <PauseIcon className="size-3.5" aria-hidden="true" />;
  }
}

function availabilityLabel(availability: DeskCandidateAvailability) {
  switch (availability) {
    case "ready":
      return <T>Ready</T>;
    case "login":
      return <T>Login required</T>;
    case "unavailable":
      return <T>Unavailable</T>;
    case "unknown":
      return <T>Status unknown</T>;
  }
}

export default function TeamShell(props: TeamShellProps) {
  const gt = useGT();
  const workspace = teamWorkspaceKey(props.environmentId, props.projectId);
  const [view, setView] = useState<"conversation" | "board">("conversation");
  // The board mounts on first open, then stays mounted (hidden) so its selection and
  // the conversation's subscription both survive the toggle without duplicate controls.
  const [boardMounted, setBoardMounted] = useState(false);
  // Arrow keys rove between the two enabled tabs (the workflow tab stays disabled).
  const moveTab = (next: "conversation" | "board") => {
    setView(next);
    document.getElementById(`yc-desk-tab-${next}`)?.focus();
  };
  const [panelExpanded, setPanelExpanded] = useState(true);
  const [draftText, setDraftText] = useState("");
  const [tags, setTags] = useState<ReadonlyArray<string>>([]);
  const [autoRoute, setAutoRoute] = useState(true);
  const [pickerOpen, setPickerOpen] = useState(false);
  const [sending, setSending] = useState(false);
  // Synchronous in-flight latch: two Enter presses in one frame must not double-post.
  const sendingRef = useRef(false);
  // One idempotent requestId per draft: Enter and the Send button share it, and a retry
  // after a failure reuses it, so the server replays instead of double-delivering.
  const draftRequestIdRef = useRef<string | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [highlightedMemberId, setHighlightedMemberId] = useState<string | null>(null);
  const toggleRef = useRef<HTMLButtonElement | null>(null);
  const memberRefs = useRef(new Map<string, HTMLLIElement>());

  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- scrolls the located member into view in the left panel after a timeline click
  useEffect(() => {
    if (highlightedMemberId === null) return;
    memberRefs.current.get(highlightedMemberId)?.scrollIntoView({ block: "nearest" });
  }, [highlightedMemberId]);

  const setDraft = (value: string) => {
    setDraftText(value);
    if (value.trim() === "") {
      draftRequestIdRef.current = null;
    } else if (draftRequestIdRef.current === null) {
      draftRequestIdRef.current = newDeskRequestId();
    }
  };

  const addTag = (memberId: string) => {
    setTags((current) => (current.includes(memberId) ? current : [...current, memberId]));
    setPickerOpen(false);
  };

  const removeTag = (memberId: string) =>
    setTags((current) => current.filter((id) => id !== memberId));

  const canSend = draftText.trim() !== "" && (autoRoute || tags.length > 0);

  const submit = async () => {
    if (draftText.trim() === "" || !canSend || sending || sendingRef.current) return;
    sendingRef.current = true;
    setSending(true);
    setError(null);
    const requestId = draftRequestIdRef.current ?? newDeskRequestId();
    const outcome = await props.deskRun(
      "post",
      { text: draftText.trim(), to: tags, auto: autoRoute },
      requestId,
    );
    sendingRef.current = false;
    setSending(false);
    if (outcome.ok) {
      setDraft("");
      setTags([]);
      // A post can create/start server tasks; the snapshot refresh feeds the board.
      props.onRefreshTasks();
    } else {
      if (outcome.code === "pending") {
        // A crashed earlier attempt strands the receipt; a fresh requestId unblocks the retry
        // instead of wedging on the same id forever.
        draftRequestIdRef.current = newDeskRequestId();
      }
      setError(outcome.message);
    }
  };

  const switchPolicy = async () => {
    const next = props.policy.mode === "B" ? "C" : "B";
    setError(null);
    const outcome = await props.deskRun("policy", { mode: next }, newDeskRequestId());
    if (outcome.ok) {
      // Only a receipt updates the displayed scope; a failure leaves the old mode in place.
      useTeamWorkspaceStore
        .getState()
        .setPolicy(workspace, { mode: next, level: props.policy.level });
      props.onRefreshTasks();
    } else {
      setError(outcome.message);
    }
  };

  const stopMember = async (task: DeskTaskSnapshot, memberName: string) => {
    setError(null);
    const outcome = await props.deskRun(
      "stop",
      { taskId: task.id, attempt: task.attempt },
      newDeskRequestId(),
    );
    if (outcome.ok) {
      // The receipt projection bumps the revision, so a stale snapshot can never roll it back.
      const state = useTeamWorkspaceStore.getState();
      const record = state.workspaces[workspace];
      if (record !== undefined) {
        state.setTasks(workspace, mergeTaskSnapshots(record.tasks, [applyStopReceipt(task)]));
      }
      props.onRefreshTasks();
    } else {
      if (isDeskRefreshCode(outcome.code)) props.onRefreshTasks();
      setError(`${memberName}: ${outcome.message}`);
    }
  };

  /** Board receipts land here: one projected task, merged only over a lower revision. */
  const updateTask = (task: DeskTaskSnapshot) => {
    const state = useTeamWorkspaceStore.getState();
    const record = state.workspaces[workspace];
    if (record !== undefined) {
      state.setTasks(workspace, mergeTaskSnapshots(record.tasks, [task]));
    }
  };

  const pauseTeam = async () => {
    setError(null);
    const outcome = await props.deskRun("stop", {}, newDeskRequestId());
    if (outcome.ok) {
      useTeamWorkspaceStore.getState().setPaused(workspace, true);
      props.onRefreshTasks();
    } else {
      if (isDeskRefreshCode(outcome.code)) props.onRefreshTasks();
      setError(outcome.message);
    }
  };

  const resumeTeam = async () => {
    setError(null);
    const outcome = await props.deskRun("resume", {}, newDeskRequestId());
    if (outcome.ok) {
      useTeamWorkspaceStore.getState().setPaused(workspace, false);
      props.onRefreshTasks();
    } else {
      if (isDeskRefreshCode(outcome.code)) props.onRefreshTasks();
      setError(outcome.message);
    }
  };

  const switchSolo = async () => {
    setError(null);
    const outcome = await props.deskRun("choose", { choice: "skip" }, newDeskRequestId());
    if (outcome.ok) {
      const state = useTeamWorkspaceStore.getState();
      state.adoptMode(workspace, "solo", outcome.revision);
      // decide(skip) consumed the pending request server-side; the client mirrors that.
      state.clearPending(workspace);
    } else {
      setError(outcome.message);
    }
  };

  const collapsePanel = () => {
    setPanelExpanded(false);
    // Focus returns to the toggle that stays mounted in the conversation header.
    toggleRef.current?.focus();
  };

  return (
    <div className="absolute inset-0 z-30 flex overflow-hidden bg-background text-foreground">
      <aside
        id="yc-desk-team-panel"
        aria-label={gt`Team panel`}
        className={cn(
          "m-4 mr-2 flex w-[328px] max-w-[328px] shrink-0 flex-col gap-4 overflow-y-auto rounded-2xl border border-border bg-card p-4 shadow-md",
          "max-lg:absolute max-lg:inset-y-4 max-lg:left-4 max-lg:z-10 max-lg:m-0 max-lg:max-w-[calc(100vw-2rem)] max-lg:shadow-2xl",
          panelExpanded ? "flex" : "hidden",
        )}
      >
        <header className="flex flex-col gap-0.5">
          <div className="flex items-center gap-2">
            <h2 className="min-w-0 flex-1 truncate text-sm font-semibold">
              {props.projectTitle ?? <T>Project</T>}
            </h2>
            <Button
              variant="ghost"
              size="icon-sm"
              aria-label={gt`Hide team panel`}
              onClick={collapsePanel}
            >
              <XIcon className="size-4" aria-hidden="true" />
            </Button>
          </div>
          <p className="text-xs text-muted-foreground">
            <T>Team workspace</T>
          </p>
        </header>
        <div className="flex flex-col gap-2">
          <h3 className="text-xs font-medium text-muted-foreground">
            <T>Members</T>
          </h3>
          <ul className="flex flex-col gap-2">
            {props.roster.members.map((member) => {
              const candidate =
                props.candidates.find((entry) => entry.instanceId === member.instance) ?? null;
              const ready = candidate?.availability === "ready";
              const activeTask =
                props.tasks.find(
                  (task) => task.member === member.id && ACTIVE_TASK_STATES.has(task.state),
                ) ?? null;
              return (
                <li
                  key={member.id}
                  ref={(node) => {
                    if (node === null) memberRefs.current.delete(member.id);
                    else memberRefs.current.set(member.id, node);
                  }}
                  data-member-id={member.id}
                  data-highlighted={highlightedMemberId === member.id ? "true" : "false"}
                  className={cn(
                    "rounded-xl border border-border bg-background/60 px-3 py-2",
                    highlightedMemberId === member.id && "ring-2 ring-ring",
                  )}
                >
                  <div className="flex items-center justify-between gap-2">
                    <span className="truncate text-sm font-medium text-foreground">
                      {member.name}
                    </span>
                    {member.id === props.roster.leader ? (
                      <span className="shrink-0 text-xs text-muted-foreground">
                        <T>Leader</T>
                      </span>
                    ) : null}
                  </div>
                  <p className="truncate text-xs text-muted-foreground">{member.role}</p>
                  <p className="truncate text-xs text-muted-foreground">
                    {candidate?.name ?? member.instance} · {member.model}
                  </p>
                  <div className="mt-1 flex items-center justify-between gap-2">
                    <p
                      className={cn(
                        "flex items-center gap-1.5 text-xs text-muted-foreground",
                        ready && "sr-only",
                      )}
                    >
                      {candidate === null ? (
                        <>
                          <PauseIcon className="size-3.5 shrink-0" aria-hidden="true" />
                          <T>Agent not installed</T>
                        </>
                      ) : (
                        <>
                          {availabilityIcon(candidate.availability)}
                          {availabilityLabel(candidate.availability)}
                        </>
                      )}
                    </p>
                    {activeTask === null ? null : (
                      <Button
                        variant="outline"
                        size="sm"
                        aria-label={gt`Stop ${member.name}`}
                        onClick={() => void stopMember(activeTask, member.name)}
                      >
                        <T>Stop</T>
                      </Button>
                    )}
                  </div>
                </li>
              );
            })}
          </ul>
        </div>
        <div className="mt-auto flex flex-col gap-2 border-t border-border pt-3">
          <Button variant="outline" size="sm" onClick={() => void switchSolo()}>
            <T>Switch to single-player</T>
          </Button>
          <Button variant="ghost" size="sm" onClick={props.onReconfigure}>
            <T>Reconfigure team</T>
          </Button>
        </div>
      </aside>

      <main className="flex min-w-0 flex-1 flex-col">
        <header className="flex items-center gap-2 border-b border-border px-4 py-3">
          <Button
            ref={(node) => {
              toggleRef.current = node;
            }}
            variant="ghost"
            size="icon-sm"
            aria-label={panelExpanded ? gt`Hide team panel` : gt`Show team panel`}
            aria-expanded={panelExpanded}
            aria-controls="yc-desk-team-panel"
            onClick={() => setPanelExpanded((current) => !current)}
          >
            {panelExpanded ? (
              <PanelLeftCloseIcon className="size-4" aria-hidden="true" />
            ) : (
              <PanelLeftIcon className="size-4" aria-hidden="true" />
            )}
          </Button>
          <h1 className="truncate text-sm font-semibold">
            {view === "conversation" ? <T>Team conversation</T> : <T>Task board</T>}
          </h1>
          <div
            role="tablist"
            aria-label={gt`Team views`}
            className="ml-auto flex items-center gap-1"
          >
            <button
              type="button"
              role="tab"
              id="yc-desk-tab-conversation"
              aria-controls="yc-desk-panel-conversation"
              aria-selected={view === "conversation"}
              tabIndex={view === "conversation" ? 0 : -1}
              onKeyDown={(event) => {
                if (event.key === "ArrowRight") {
                  event.preventDefault();
                  moveTab("board");
                }
              }}
              onClick={() => setView("conversation")}
              className={cn(
                "rounded-lg px-3 py-1.5 text-sm focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring",
                view === "conversation"
                  ? "bg-accent text-foreground"
                  : "text-muted-foreground hover:bg-accent/50",
              )}
            >
              <T>Conversation</T>
            </button>
            <button
              type="button"
              role="tab"
              id="yc-desk-tab-board"
              aria-controls="yc-desk-panel-board"
              aria-selected={view === "board"}
              tabIndex={view === "board" ? 0 : -1}
              onKeyDown={(event) => {
                if (event.key === "ArrowLeft") {
                  event.preventDefault();
                  moveTab("conversation");
                }
              }}
              onClick={() => {
                setBoardMounted(true);
                setView("board");
              }}
              className={cn(
                "rounded-lg px-3 py-1.5 text-sm focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring",
                view === "board"
                  ? "bg-accent text-foreground"
                  : "text-muted-foreground hover:bg-accent/50",
              )}
            >
              <T>Board</T>
            </button>
            <button
              type="button"
              role="tab"
              aria-disabled="true"
              disabled
              className="cursor-not-allowed rounded-lg px-3 py-1.5 text-sm text-muted-foreground/60"
            >
              <T>Workflow</T>
            </button>
          </div>
        </header>

        <div className="flex min-h-0 flex-1 justify-center">
          <div
            id="yc-desk-panel-conversation"
            role="tabpanel"
            aria-labelledby="yc-desk-tab-conversation"
            className={cn(
              "w-full max-w-[900px] flex-col",
              view === "conversation" ? "flex" : "hidden",
            )}
          >
            <TeamConversation
              key={props.projectId}
              environmentId={props.environmentId}
              projectId={props.projectId}
              room={props.room}
              roster={props.roster}
              tasks={props.tasks}
              deskEventsAtom={props.deskEventsAtom}
              highlightedMemberId={highlightedMemberId}
              onLocateMember={setHighlightedMemberId}
            />
          </div>
          {!boardMounted ? null : (
            <div
              id="yc-desk-panel-board"
              role="tabpanel"
              aria-labelledby="yc-desk-tab-board"
              className={cn(
                "min-h-0 w-full max-w-[900px] flex-col",
                view === "board" ? "flex" : "hidden",
              )}
            >
              <TaskBoard
                roster={props.roster}
                candidates={props.candidates}
                tasks={props.tasks}
                paused={props.paused}
                policy={props.policy}
                deskRun={props.deskRun}
                onTaskUpdated={updateTask}
                onConflict={() => props.onRefreshTasks()}
                onPausedChanged={(paused) =>
                  useTeamWorkspaceStore.getState().setPaused(workspace, paused)
                }
              />
            </div>
          )}
        </div>

        <div
          className={cn(
            "border-t border-border px-4 py-3",
            view === "conversation" ? "flex justify-center" : "hidden",
          )}
        >
          <div className="flex w-full max-w-[900px] flex-col gap-2">
            {props.deliveryPending === null ? null : (
              <div
                role="alert"
                className="flex items-center justify-between gap-2 rounded-xl border border-border bg-card px-3 py-2"
              >
                <p className="text-sm text-muted-foreground">
                  {props.deliveryError === null ? (
                    <T>Delivering your first message…</T>
                  ) : (
                    props.deliveryError
                  )}
                </p>
                {props.deliveryError === null ? null : (
                  <Button variant="outline" size="sm" onClick={props.onRetryDelivery}>
                    <T>Retry delivery</T>
                  </Button>
                )}
              </div>
            )}
            <form
              className="flex flex-col gap-2 rounded-2xl border border-border bg-card p-3 shadow-md"
              onSubmit={(event) => {
                event.preventDefault();
                void submit();
              }}
            >
              {tags.length === 0 ? null : (
                <ul aria-label={gt`Recipients`} className="flex flex-wrap items-center gap-1.5">
                  {tags.map((memberId) => {
                    const member = props.roster.members.find((entry) => entry.id === memberId);
                    const name = member?.name ?? memberId;
                    return (
                      <li
                        key={memberId}
                        data-member-tag={memberId}
                        className="flex items-center gap-1 rounded-full border border-border bg-background px-2 py-0.5 text-xs text-foreground"
                      >
                        <AtSignIcon className="size-3" aria-hidden="true" />
                        <span>{name}</span>
                        <button
                          type="button"
                          aria-label={gt`Remove ${name}`}
                          className="rounded-full hover:bg-accent focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring"
                          onClick={() => removeTag(memberId)}
                        >
                          <XIcon className="size-3" aria-hidden="true" />
                        </button>
                      </li>
                    );
                  })}
                </ul>
              )}
              <div className="relative">
                <Textarea
                  aria-label={gt`Message the team`}
                  value={draftText}
                  disabled={sending}
                  onChange={(event) => setDraft(event.target.value)}
                  onKeyDown={(event) => {
                    if (event.key === "Enter" && !event.shiftKey) {
                      event.preventDefault();
                      void submit();
                    }
                  }}
                />
                {pickerOpen ? (
                  <div
                    role="group"
                    aria-label={gt`Mention members`}
                    className="absolute inset-x-0 bottom-full z-10 mb-1 flex max-h-56 flex-col gap-1 overflow-y-auto rounded-xl border border-border bg-card p-2 shadow-lg"
                  >
                    {props.roster.members.map((member) => (
                      <button
                        key={member.id}
                        type="button"
                        aria-label={gt`Mention ${member.name}`}
                        disabled={tags.includes(member.id)}
                        onClick={() => addTag(member.id)}
                        className="flex items-center justify-between gap-2 rounded-lg px-2 py-1.5 text-left text-sm text-foreground hover:bg-accent focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring disabled:pointer-events-none disabled:opacity-60"
                      >
                        <span>{member.name}</span>
                        <span className="text-xs text-muted-foreground">{member.role}</span>
                      </button>
                    ))}
                  </div>
                ) : null}
              </div>
              <div className="flex flex-wrap items-center justify-between gap-2">
                <div className="flex flex-wrap items-center gap-2">
                  <Button
                    type="button"
                    variant="outline"
                    size="sm"
                    aria-label={gt`Mention members`}
                    aria-expanded={pickerOpen}
                    onClick={() => setPickerOpen((current) => !current)}
                  >
                    <AtSignIcon className="size-3.5" aria-hidden="true" />
                    <T>Mention</T>
                  </Button>
                  <Button
                    type="button"
                    variant="outline"
                    size="sm"
                    aria-pressed={autoRoute}
                    aria-label={autoRoute ? gt`Smart routing on` : gt`Manual routing`}
                    onClick={() => setAutoRoute((current) => !current)}
                  >
                    <BotIcon className="size-3.5" aria-hidden="true" />
                    {autoRoute ? <T>Smart routing</T> : <T>Manual routing</T>}
                  </Button>
                  <Button
                    type="button"
                    variant="outline"
                    size="sm"
                    aria-label={
                      props.policy.mode === "B" ? gt`Switch to mode C` : gt`Switch to mode B`
                    }
                    onClick={() => void switchPolicy()}
                  >
                    {props.policy.mode === "B" ? (
                      <T>Mode B · full autonomy</T>
                    ) : (
                      <T>Mode C · level</T>
                    )}
                    {props.policy.mode === "C" ? ` ${props.policy.level}` : null}
                  </Button>
                  {props.paused ? (
                    <Button
                      type="button"
                      variant="outline"
                      size="sm"
                      aria-label={gt`Resume team`}
                      onClick={() => void resumeTeam()}
                    >
                      <PlayIcon className="size-3.5" aria-hidden="true" />
                      <T>Resume team</T>
                    </Button>
                  ) : (
                    <Button
                      type="button"
                      variant="outline"
                      size="sm"
                      aria-label={gt`Pause team`}
                      onClick={() => void pauseTeam()}
                    >
                      <PauseIcon className="size-3.5" aria-hidden="true" />
                      <T>Pause team</T>
                    </Button>
                  )}
                </div>
                <div className="flex items-center gap-2">
                  <p className="text-xs text-muted-foreground">
                    {!autoRoute && tags.length === 0 ? (
                      <T>Select a member or enable smart routing.</T>
                    ) : autoRoute ? (
                      <T>Smart routing picks the members.</T>
                    ) : (
                      <T>Sends to the selected members.</T>
                    )}
                  </p>
                  <Button type="submit" disabled={sending || !canSend}>
                    <T>Send</T>
                  </Button>
                </div>
              </div>
              {error === null ? null : (
                <p role="alert" className="text-sm text-destructive">
                  {error}
                </p>
              )}
            </form>
          </div>
        </div>
      </main>
    </div>
  );
}
