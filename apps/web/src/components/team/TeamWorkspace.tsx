import { AtSignIcon, BotIcon, PauseIcon, PlayIcon, UsersIcon, XIcon } from "lucide-react";
import { T, useGT } from "gt-react";
import { useEffect, useRef, useState } from "react";

import type {
  DeskAction,
  DeskCommand,
  DeskTaskSnapshot,
  EnvironmentId,
  ProjectId,
  Roster,
} from "@t3tools/contracts";
import { Button } from "~/components/ui/button";
import { Textarea } from "~/components/ui/textarea";
import { cn } from "~/lib/utils";
import type { serverEnvironment } from "~/state/server";

import { applyStopReceipt, isDeskRefreshCode, mergeTaskSnapshots } from "./Board";
import {
  newDeskRequestId,
  teamWorkspaceKey,
  useTeamWorkspaceStore,
  type DeskCandidate,
  type DeskCandidateAvailability,
  type DeskCommandOutcome,
  type DeskDiscussOutcome,
  type DeskDiscussRequest,
  type TeamWorkspaceRecord,
} from "./SetupView";
import TeamConversation from "./TeamConversation";
import TaskBoard from "./TaskBoard";
import TeamSetup from "./TeamSetup";
import { TeamShell } from "./TeamShell";

/**
 * C16 parent container: owns the draft, the task store projections and every handler,
 * and feeds rendered nodes + i18n labels into the presentational TeamShell. This is the
 * connected component ChatView renders; it keeps all C13–C15 behavior unchanged.
 */
export type TeamWorkspaceProps = {
  readonly environmentId: EnvironmentId;
  readonly projectId: ProjectId;
  readonly projectTitle: string | null;
  readonly room: string;
  /** The live workspace record from the shared team store (mode/roster/tasks/policy/…). */
  readonly record: TeamWorkspaceRecord;
  readonly candidates: ReadonlyArray<DeskCandidate>;
  /** The live DeskEvent stream for this workspace room, as the C12 subscription family. */
  readonly deskEventsAtom: typeof serverEnvironment.deskEvents;
  /** True while the environment config (and therefore the candidate list) is still loading. */
  readonly loading: boolean;
  /** Runs one desk command with an explicit idempotent requestId. */
  readonly deskRun: (
    action: DeskAction,
    body: DeskCommand["body"],
    requestId: string,
  ) => Promise<DeskCommandOutcome>;
  readonly deskChoose: (
    input: { readonly choice: "confirm"; readonly roster: Roster } | { readonly choice: "skip" },
  ) => Promise<DeskCommandOutcome>;
  readonly deskSaveDraft: (draft: string) => Promise<DeskCommandOutcome>;
  /** Read-only team-design discussion with one explicitly chosen local advisor. */
  readonly discussAdvisor: (input: DeskDiscussRequest) => Promise<DeskDiscussOutcome>;
  readonly onTeamConfirmed: (roster: Roster, revision: number) => void;
  readonly onTeamSkipped: (revision: number) => void;
  /** Re-runs the failed park post with the same requestId. */
  readonly onRetryPark: () => void;
  /** Cancel keeps the workspace unconfigured; ChatView restores the parked prompt. */
  readonly onCancelSetup: () => void;
  /** Forces one more delivery attempt after a failure. */
  readonly onRetryDelivery: () => void;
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

export default function TeamWorkspace(props: TeamWorkspaceProps) {
  const gt = useGT();
  const record = props.record;
  const workspace = teamWorkspaceKey(props.environmentId, props.projectId);
  const [tab, setTab] = useState<"conversation" | "board">("conversation");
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
  const memberRefs = useRef(new Map<string, HTMLLIElement>());

  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- scrolls the located member into view in the left panel after a timeline click
  useEffect(() => {
    if (highlightedMemberId === null) return;
    memberRefs.current.get(highlightedMemberId)?.scrollIntoView({ block: "nearest" });
  }, [highlightedMemberId]);

  const labels = { conversation: gt`Conversation`, board: gt`Board` };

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
    const next = record.policy.mode === "B" ? "C" : "B";
    setError(null);
    const outcome = await props.deskRun("policy", { mode: next }, newDeskRequestId());
    if (outcome.ok) {
      // Only a receipt updates the displayed scope; a failure leaves the old mode in place.
      useTeamWorkspaceStore
        .getState()
        .setPolicy(workspace, { mode: next, level: record.policy.level });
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
      const current = state.workspaces[workspace];
      if (current !== undefined && task.state !== "stopping") {
        state.setTasks(workspace, mergeTaskSnapshots(current.tasks, [applyStopReceipt(task)]));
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
    const current = state.workspaces[workspace];
    if (current !== undefined) {
      state.setTasks(workspace, mergeTaskSnapshots(current.tasks, [task]));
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
    const outcome = await props.deskChoose({ choice: "skip" });
    if (outcome.ok) {
      const state = useTeamWorkspaceStore.getState();
      state.adoptMode(workspace, "solo", outcome.revision);
      // decide(skip) consumed the pending request server-side; the client mirrors that.
      state.clearPending(workspace);
    } else {
      setError(outcome.message);
    }
  };

  // ── Setup: the unconfigured/editing surface; TeamShell never falls into solo here ──
  if (record.setupOpen) {
    return (
      <TeamShell
        mode="setup"
        tab="conversation"
        setup={
          <TeamSetup
            environmentId={props.environmentId}
            projectId={props.projectId}
            projectTitle={props.projectTitle}
            room={props.room}
            pendingPrompt={record.pending?.prompt ?? null}
            pendingHasNonTextContent={record.pending?.hasNonTextContent === true}
            pendingParkState={record.pending?.parkState ?? null}
            pendingParkError={record.pending?.parkError ?? null}
            onRetryPark={props.onRetryPark}
            candidates={props.candidates}
            loading={props.loading}
            choose={props.deskChoose}
            saveDraft={props.deskSaveDraft}
            initialRoster={record.roster}
            discussAdvisor={props.discussAdvisor}
            onConfirmed={props.onTeamConfirmed}
            onSkipped={props.onTeamSkipped}
            onCancel={props.onCancelSetup}
          />
        }
        solo={null}
        conversation={null}
        board={null}
        sidebar={null}
        labels={labels}
        select={setTab}
      />
    );
  }

  // ── Solo: the single-player surface keeps rendering underneath, unchanged ──
  if (record.mode === "solo") {
    return (
      <TeamShell
        mode="solo"
        tab="conversation"
        setup={null}
        solo={null}
        conversation={null}
        board={null}
        sidebar={null}
        labels={labels}
        select={setTab}
      />
    );
  }

  if (record.mode !== "team" || record.roster === null) {
    return null;
  }
  const roster = record.roster;

  const sidebar = (
    <>
      <header className="flex flex-col gap-0.5">
        <h2 className="min-w-0 truncate text-sm font-semibold">
          {props.projectTitle ?? <T>Project</T>}
        </h2>
        <p className="text-xs text-muted-foreground">
          <T>Team workspace</T>
        </p>
      </header>
      <div className="flex flex-col gap-2">
        <h3 className="text-xs font-medium text-muted-foreground">
          <T>Members</T>
        </h3>
        <ul className="flex flex-col gap-2">
          {roster.members.map((member) => {
            const candidate =
              props.candidates.find((entry) => entry.instanceId === member.instance) ?? null;
            const ready = candidate?.availability === "ready";
            const activeTask =
              record.tasks.find(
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
                  {member.id === roster.leader ? (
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
    </>
  );

  const conversation = (
    <>
      <TeamConversation
        key={props.projectId}
        environmentId={props.environmentId}
        projectId={props.projectId}
        room={props.room}
        roster={roster}
        tasks={record.tasks}
        deskEventsAtom={props.deskEventsAtom}
        onRefreshTasks={props.onRefreshTasks}
        highlightedMemberId={highlightedMemberId}
        onLocateMember={setHighlightedMemberId}
      />
      <div className="border-t border-border px-4 py-3">
        <div className="flex w-full flex-col gap-2">
          {record.deliveryPending === null ? null : (
            <div
              role="alert"
              className="flex items-center justify-between gap-2 rounded-xl border border-border bg-card px-3 py-2"
            >
              <p className="text-sm text-muted-foreground">
                {record.deliveryError === null ? (
                  <T>Delivering your first message…</T>
                ) : (
                  record.deliveryError
                )}
              </p>
              {record.deliveryError === null ? null : (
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
                  const member = roster.members.find((entry) => entry.id === memberId);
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
                  {roster.members.map((member) => (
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
                    record.policy.mode === "B" ? gt`Switch to mode C` : gt`Switch to mode B`
                  }
                  onClick={() => void switchPolicy()}
                >
                  {record.policy.mode === "B" ? (
                    <T>Mode B · full autonomy</T>
                  ) : (
                    <T>Mode C · level</T>
                  )}
                  {record.policy.mode === "C" ? ` ${record.policy.level}` : null}
                </Button>
                {record.paused ? (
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
    </>
  );

  const board = (
    <TaskBoard
      roster={roster}
      candidates={props.candidates}
      tasks={record.tasks}
      paused={record.paused}
      policy={record.policy}
      deskRun={props.deskRun}
      onTaskUpdated={updateTask}
      onConflict={() => props.onRefreshTasks()}
      onPausedChanged={(paused) => useTeamWorkspaceStore.getState().setPaused(workspace, paused)}
    />
  );

  return (
    <TeamShell
      mode="team"
      tab={tab}
      setup={null}
      solo={null}
      conversation={conversation}
      board={board}
      sidebar={sidebar}
      labels={labels}
      select={setTab}
    />
  );
}
