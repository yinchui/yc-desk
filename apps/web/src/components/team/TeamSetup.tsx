import {
  ArrowLeftIcon,
  CircleAlertIcon,
  CircleCheckIcon,
  SendIcon,
  PlusIcon,
  TrashIcon,
  TriangleAlertIcon,
} from "lucide-react";
import { useState, useRef } from "react";
import { T, useGT } from "gt-react";

import type {
  DeskAdvisorTurn,
  EnvironmentId,
  ModelSelection,
  ProjectId,
  Roster,
} from "@t3tools/contracts";
import { Button } from "~/components/ui/button";
import { Input } from "~/components/ui/input";
import { Label } from "~/components/ui/label";
import {
  Select,
  SelectItem,
  SelectPopup,
  SelectTrigger,
  SelectValue,
} from "~/components/ui/select";
import { Textarea } from "~/components/ui/textarea";

import {
  modelEffortOptions,
  newDeskRequestId,
  rosterDraftProblem,
  rosterDraftFromRoster,
  rosterFromDraft,
  type DeskCandidate,
  type DeskCandidateAvailability,
  type DeskCandidateDiagnostic,
  type DeskCommandOutcome,
  type DeskDiscussOutcome,
  type DeskDiscussRequest,
  type DeskRosterDraft,
  type DeskRosterDraftMember,
  type RosterDraftProblem,
} from "./SetupView";

export type TeamSetupProps = {
  readonly environmentId: EnvironmentId;
  readonly projectId: ProjectId;
  readonly projectTitle: string | null;
  readonly room: string;
  /** The pending original request, held until the user confirms or skips. */
  readonly pendingPrompt: string | null;
  /**
   * True when the parked draft carries attachments or context. Team delivery does not
   * support them yet, so confirm stays blocked and skip keeps the full draft.
   */
  readonly pendingHasNonTextContent: boolean;
  /**
   * The server-side park record's state; confirm and skip stay disabled until the park
   * post has a definitive receipt, so a choose can never race a late park.
   */
  readonly pendingParkState: "parking" | "parked" | "failed" | null;
  readonly pendingParkError: string | null;
  /** Re-runs the park post with the same requestId after a failure. */
  readonly onRetryPark: () => void;
  /** Candidates projected from this machine's local providers; never hard-coded. */
  readonly candidates: ReadonlyArray<DeskCandidate>;
  /** True while the environment config (and therefore the candidate list) is still loading. */
  readonly loading: boolean;
  /** Existing confirmed roster when reconfiguring; prefills the editable draft. */
  readonly initialRoster: Roster | null;
  /** Read-only team-design discussion with one explicitly chosen local advisor. */
  readonly discussAdvisor: (input: DeskDiscussRequest) => Promise<DeskDiscussOutcome>;
  readonly choose: (
    input: { readonly choice: "confirm"; readonly roster: Roster } | { readonly choice: "skip" },
  ) => Promise<DeskCommandOutcome>;
  /** Persists the working roster draft through the C12 draft action; no delivery. */
  readonly saveDraft: (draft: string) => Promise<DeskCommandOutcome>;
  readonly onConfirmed: (roster: Roster, revision: number) => void;
  /** Called with the receipt revision once the skip choice was saved. */
  readonly onSkipped: (revision: number) => void;
  /** Cancel keeps the workspace unconfigured; the pending message is not delivered. */
  readonly onCancel: () => void;
};

function availabilityIcon(availability: DeskCandidateAvailability) {
  switch (availability) {
    case "ready":
      return <CircleCheckIcon className="size-3.5" aria-hidden="true" />;
    case "login":
    case "unknown":
      return <CircleAlertIcon className="size-3.5" aria-hidden="true" />;
    case "unavailable":
      return <TriangleAlertIcon className="size-3.5" aria-hidden="true" />;
  }
}

function availabilityLabel(availability: DeskCandidateAvailability) {
  switch (availability) {
    case "ready":
      return <T>Available</T>;
    case "login":
      return <T>Login required</T>;
    case "unavailable":
      return <T>Unavailable</T>;
    case "unknown":
      return <T>Status unknown</T>;
  }
}

function candidateDiagnosticLabel(diagnostic: DeskCandidateDiagnostic) {
  switch (diagnostic) {
    case "not-installed":
      return <T>Provider CLI is not installed.</T>;
    case "disabled":
      return <T>Provider is disabled.</T>;
    case "unavailable":
      return <T>Provider is not available.</T>;
    case "login":
      return <T>Sign in to this provider first.</T>;
    case "unknown":
      return <T>Provider status is not yet known.</T>;
  }
}

function rosterProblemLabel(problem: RosterDraftProblem | null) {
  switch (problem) {
    case null:
      return null;
    case "empty":
      return <T>Add at least one member.</T>;
    case "duplicate-ids":
      return <T>Member ids must be unique.</T>;
    case "leader-not-member":
      return <T>The leader must be one of the members.</T>;
    case "missing-fields":
      return <T>Every member needs a name, role, agent, model and prompt.</T>;
    case "agent-not-ready":
      return <T>Every member needs a ready local agent.</T>;
    case "level-out-of-range":
      return <T>Every member level must be between 0 and 4.</T>;
  }
}

function levelLabel(level: number) {
  switch (level) {
    case 0:
      return <T>Level 0 · read-only</T>;
    case 1:
      return <T>Level 1 · approve every change</T>;
    case 2:
      return <T>Level 2 · approve the plan first</T>;
    case 3:
      return <T>Level 3 · plan and execute</T>;
    case 4:
      return <T>Level 4 · work until done</T>;
    default:
      return (
        <>
          <T>Level</T> {level}
        </>
      );
  }
}

export default function TeamSetup(props: TeamSetupProps) {
  const gt = useGT();
  const [view, setView] = useState<"entries" | "manual" | "discuss">("entries");
  const initialDraft =
    props.initialRoster === null ? null : rosterDraftFromRoster(props.initialRoster);
  const [members, setMembers] = useState<ReadonlyArray<DeskRosterDraftMember>>(
    initialDraft?.members ?? [],
  );
  const [leader, setLeader] = useState<string | null>(initialDraft?.leader ?? null);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [draftSaved, setDraftSaved] = useState(false);
  // Synchronous in-flight latch: two Enter presses in one frame must not double-submit.
  const busyRef = useRef(false);
  const [advisorInstance, setAdvisorInstance] = useState("");
  const [advisorModel, setAdvisorModel] = useState("");
  const [discussion, setDiscussion] = useState<
    ReadonlyArray<DeskAdvisorTurn & { readonly id: string }>
  >([]);
  const [discussionMessage, setDiscussionMessage] = useState("");
  const [discussionError, setDiscussionError] = useState<string | null>(null);
  const [discussing, setDiscussing] = useState(false);
  const discussBusyRef = useRef(false);
  const discussRequestIdRef = useRef<string | null>(null);

  const readyInstances = new Set(
    props.candidates
      .filter((candidate) => candidate.availability === "ready")
      .map((candidate) => candidate.instanceId),
  );
  const readyAdvisorCandidates = props.candidates.filter(
    (candidate) => candidate.availability === "ready" && candidate.models.length > 0,
  );
  const selectedAdvisor =
    readyAdvisorCandidates.find((candidate) => candidate.instanceId === advisorInstance) ??
    readyAdvisorCandidates[0] ??
    null;
  const selectedAdvisorModel =
    selectedAdvisor === null
      ? null
      : (selectedAdvisor.models.find((model) => model.slug === advisorModel) ??
        selectedAdvisor.models[0] ??
        null);
  const draft: DeskRosterDraft = { members, leader };
  const problem = rosterDraftProblem(draft, readyInstances);
  const parking = props.pendingParkState === "parking";
  const parkFailed = props.pendingParkState === "failed";
  const canConfirm =
    problem === null &&
    !props.loading &&
    !busy &&
    !props.pendingHasNonTextContent &&
    !parking &&
    !parkFailed;

  const updateMember = (index: number, patch: Partial<DeskRosterDraftMember>) =>
    setMembers((previous) =>
      previous.map((member, position) => (position === index ? { ...member, ...patch } : member)),
    );

  const removeMember = (index: number) => {
    setMembers((previous) => previous.filter((_member, position) => position !== index));
    setLeader((current) => {
      const remaining = new Set(
        members.filter((_m, position) => position !== index).map((m) => m.id),
      );
      return current !== null && !remaining.has(current) ? null : current;
    });
  };

  const addMember = () => {
    const first = props.candidates[0];
    const member: DeskRosterDraftMember = {
      id: newDeskRequestId(),
      name: first?.name ?? "",
      role: "",
      prompt: "",
      instance: first?.instanceId ?? "",
      model: first?.models[0]?.slug ?? "",
      effort: "",
      tools: [],
      level: 0,
    };
    setMembers((previous) => [...previous, member]);
    setDraftSaved(false);
  };

  const confirm = async () => {
    if (!canConfirm || busyRef.current) return;
    busyRef.current = true;
    const roster = rosterFromDraft(draft);
    setBusy(true);
    setError(null);
    const outcome = await props.choose({ choice: "confirm", roster });
    busyRef.current = false;
    setBusy(false);
    if (outcome.ok) {
      props.onConfirmed(roster, outcome.revision);
    } else {
      setError(outcome.message);
    }
  };

  const skip = async () => {
    if (busy || props.loading || busyRef.current || parking || parkFailed) return;
    busyRef.current = true;
    setBusy(true);
    setError(null);
    const outcome = await props.choose({ choice: "skip" });
    busyRef.current = false;
    setBusy(false);
    if (outcome.ok) {
      props.onSkipped(outcome.revision);
    } else {
      setError(outcome.message);
    }
  };

  const saveDraft = async () => {
    if (busy || props.loading || busyRef.current) return;
    busyRef.current = true;
    setBusy(true);
    setError(null);
    setDraftSaved(false);
    const outcome = await props.saveDraft(
      JSON.stringify({ members, leader, project: props.projectTitle }),
    );
    busyRef.current = false;
    setBusy(false);
    if (outcome.ok) {
      setDraftSaved(true);
    } else {
      setError(outcome.message);
    }
  };

  const submitDiscussion = async () => {
    const message = discussionMessage.trim();
    if (
      discussing ||
      discussBusyRef.current ||
      props.loading ||
      selectedAdvisor === null ||
      selectedAdvisorModel === null ||
      message === ""
    ) {
      return;
    }
    discussBusyRef.current = true;
    setDiscussing(true);
    setDiscussionError(null);
    const requestId = discussRequestIdRef.current ?? newDeskRequestId();
    const previous = discussion;
    const draftRoster =
      rosterDraftProblem(draft, readyInstances) === null ? rosterFromDraft(draft) : null;
    const outcome = await props.discussAdvisor({
      requestId,
      advisor: {
        instanceId: selectedAdvisor.instanceId as ModelSelection["instanceId"],
        model: selectedAdvisorModel.slug,
      },
      goal: props.pendingPrompt ?? props.projectTitle ?? "",
      message,
      history: previous.map(({ role, text }) => ({ role, text })),
      draft: draftRoster,
    });
    discussBusyRef.current = false;
    setDiscussing(false);
    if (outcome.ok) {
      setDiscussion([
        ...previous,
        { id: newDeskRequestId(), role: "user", text: message },
        { id: newDeskRequestId(), role: "advisor", text: outcome.reply },
      ]);
      setDiscussionMessage("");
      discussRequestIdRef.current = null;
      if (outcome.roster !== null) {
        const next = rosterDraftFromRoster(outcome.roster);
        setMembers(next.members);
        setLeader(next.leader);
        setDraftSaved(false);
      }
    } else {
      if (outcome.code === "pending") discussRequestIdRef.current = newDeskRequestId();
      setDiscussionError(outcome.message);
    }
  };

  const errorRow =
    error === null ? null : (
      <p role="alert" className="flex items-start gap-2 text-sm text-destructive">
        <CircleAlertIcon className="mt-0.5 size-4 shrink-0" aria-hidden="true" />
        {error}
      </p>
    );

  return (
    <section
      aria-label={gt`YC Desk team setup`}
      className="absolute inset-0 z-30 overflow-y-auto bg-background scrollbar-gutter-both"
    >
      <div className="mx-auto flex min-h-full w-full max-w-3xl flex-col gap-6 px-6 py-10">
        <header className="flex flex-col gap-1.5">
          <h1 className="text-xl font-semibold text-foreground">
            <T>YC Desk first-time team setup</T>
          </h1>
          <p className="text-sm text-muted-foreground">
            <T>
              Your first request is held while you decide how to run it. Nothing is delivered until
              you confirm or skip.
            </T>
          </p>
        </header>

        {props.pendingPrompt === null ? null : (
          <div className="rounded-xl border border-border bg-card px-4 py-3">
            <p className="text-xs font-medium text-muted-foreground">
              <T>Pending message</T>
            </p>
            <p className="mt-1 break-words text-sm text-foreground">{props.pendingPrompt}</p>
          </div>
        )}

        {parking ? (
          <p aria-live="polite" className="text-sm text-muted-foreground">
            <T>Parking your message…</T>
          </p>
        ) : null}
        {parkFailed ? (
          <div
            role="alert"
            className="flex flex-col gap-2 rounded-xl border border-border bg-card px-4 py-3"
          >
            <p className="text-sm text-destructive">
              {props.pendingParkError ?? <T>The message could not be parked.</T>}
            </p>
            <div>
              <Button variant="outline" size="sm" onClick={props.onRetryPark}>
                <T>Retry parking</T>
              </Button>
            </div>
          </div>
        ) : null}

        {props.pendingHasNonTextContent ? (
          <div
            role="alert"
            className="flex items-start gap-2 rounded-xl border border-border bg-card px-4 py-3"
          >
            <TriangleAlertIcon className="mt-0.5 size-4 shrink-0" aria-hidden="true" />
            <div className="flex flex-col gap-1">
              <p className="text-sm font-medium text-foreground">
                <T>Attachments and context are not delivered to the team yet.</T>
              </p>
              <p className="text-sm text-muted-foreground">
                <T>
                  Team confirm is disabled for this message. Skip keeps the whole message, including
                  attachments and context, on the single-player path.
                </T>
              </p>
            </div>
          </div>
        ) : null}

        {view === "entries" ? (
          <>
            <div
              role="group"
              aria-label={gt`Choose how to set up the team`}
              className="flex flex-col gap-2"
            >
              <button
                type="button"
                disabled={props.loading || readyAdvisorCandidates.length === 0}
                onClick={() => setView("discuss")}
                className="flex flex-col items-start gap-1 rounded-xl border border-border bg-card px-4 py-3 text-left transition-colors hover:bg-accent focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring disabled:pointer-events-none disabled:opacity-64"
              >
                <span className="flex items-center gap-2 text-sm font-medium text-foreground">
                  <CircleAlertIcon className="size-4" aria-hidden="true" />
                  <T>Discuss with a local advisor</T>
                </span>
                <span className="text-sm text-muted-foreground">
                  {readyAdvisorCandidates.length === 0 ? (
                    <T>
                      No ready local agent is available for discussion yet. Manual setup and skip
                      stay available.
                    </T>
                  ) : (
                    <T>
                      Talk with a local agent to design roles and get a roster draft. It never runs
                      your task or changes files.
                    </T>
                  )}
                </span>
              </button>
              <button
                type="button"
                disabled={props.loading}
                onClick={() => setView("manual")}
                className="flex flex-col items-start gap-1 rounded-xl border border-border bg-card px-4 py-3 text-left transition-colors hover:bg-accent focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring disabled:pointer-events-none disabled:opacity-64"
              >
                <span className="flex items-center gap-2 text-sm font-medium text-foreground">
                  <PlusIcon className="size-4" aria-hidden="true" />
                  <T>Manual setup</T>
                </span>
                <span className="text-sm text-muted-foreground">
                  <T>Add members one by one: name, role, agent, model, tools and level.</T>
                </span>
              </button>
              <button
                type="button"
                disabled={props.loading || parking || parkFailed}
                onClick={() => void skip()}
                className="flex flex-col items-start gap-1 rounded-xl border border-border bg-card px-4 py-3 text-left transition-colors hover:bg-accent focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring disabled:pointer-events-none disabled:opacity-64"
              >
                <span className="flex items-center gap-2 text-sm font-medium text-foreground">
                  <ArrowLeftIcon className="size-4" aria-hidden="true" />
                  <T>Skip and stay single-player</T>
                </span>
                <span className="text-sm text-muted-foreground">
                  <T>Deliver the pending message through the regular single-player path.</T>
                </span>
              </button>
            </div>
            <div className="flex items-center justify-between gap-3">
              <Button variant="ghost" onClick={props.onCancel} disabled={busy}>
                <T>Cancel</T>
              </Button>
              {props.loading ? (
                <p className="text-sm text-muted-foreground">
                  <T>Loading local providers…</T>
                </p>
              ) : null}
            </div>
          </>
        ) : view === "manual" ? (
          <>
            <div className="flex items-center gap-2">
              <Button
                variant="ghost"
                size="icon"
                aria-label={gt`Back to setup choices`}
                onClick={() => setView("entries")}
              >
                <ArrowLeftIcon className="size-4" />
              </Button>
              <h2 className="text-base font-semibold text-foreground">
                <T>Team members</T>
              </h2>
            </div>

            {props.candidates.length === 0 ? (
              <p className="text-sm text-muted-foreground">
                <T>
                  No local agents are available on this machine, so the team cannot run yet. Save a
                  draft and finish later, or skip to single-player.
                </T>
              </p>
            ) : null}

            <div className="flex flex-col gap-4">
              {members.map((member, index) => {
                const candidate =
                  props.candidates.find((entry) => entry.instanceId === member.instance) ?? null;
                const model =
                  candidate?.models.find((entry) => entry.slug === member.model) ?? null;
                const effortOptions = model === null ? [] : modelEffortOptions(model);
                return (
                  <div
                    key={member.id}
                    className="flex flex-col gap-3 rounded-xl border border-border bg-card px-4 py-4"
                  >
                    <div className="flex items-center justify-between gap-2">
                      <p className="text-sm font-medium text-foreground">
                        <T>Member</T>
                      </p>
                      <Button
                        variant="ghost"
                        size="icon-sm"
                        aria-label={gt`Remove member`}
                        onClick={() => removeMember(index)}
                      >
                        <TrashIcon className="size-4" />
                      </Button>
                    </div>
                    <div className="grid grid-cols-1 gap-3 sm:grid-cols-2">
                      <div className="flex flex-col gap-1.5">
                        <Label htmlFor={`${member.id}-name`}>
                          <T>Name</T>
                        </Label>
                        <Input
                          id={`${member.id}-name`}
                          value={member.name}
                          onChange={(event) => updateMember(index, { name: event.target.value })}
                        />
                      </div>
                      <div className="flex flex-col gap-1.5">
                        <Label htmlFor={`${member.id}-role`}>
                          <T>Role</T>
                        </Label>
                        <Input
                          id={`${member.id}-role`}
                          value={member.role}
                          onChange={(event) => updateMember(index, { role: event.target.value })}
                        />
                      </div>
                    </div>
                    <div className="flex flex-col gap-1.5">
                      <Label>
                        <T>Agent</T>
                      </Label>
                      <Select
                        value={member.instance}
                        onValueChange={(value) => {
                          if (value === null) return;
                          const next = props.candidates.find((entry) => entry.instanceId === value);
                          updateMember(index, {
                            instance: value,
                            ...(next !== undefined ? { model: next.models[0]?.slug ?? "" } : {}),
                          });
                        }}
                      >
                        <SelectTrigger
                          aria-label={gt({ context: "team member agent picker" })`Agent`}
                        >
                          <SelectValue>{candidate?.name ?? member.instance}</SelectValue>
                        </SelectTrigger>
                        <SelectPopup>
                          {props.candidates.map((entry) => (
                            <SelectItem key={entry.instanceId} value={entry.instanceId}>
                              {entry.name}
                            </SelectItem>
                          ))}
                        </SelectPopup>
                      </Select>
                      {candidate === null ? null : (
                        <span className="flex items-center gap-1.5 text-xs text-muted-foreground">
                          {availabilityIcon(candidate.availability)}
                          {availabilityLabel(candidate.availability)}
                          {candidate.diagnostic === null ? null : (
                            <span className="text-muted-foreground">
                              · {candidateDiagnosticLabel(candidate.diagnostic)}
                            </span>
                          )}
                        </span>
                      )}
                    </div>
                    <div className="grid grid-cols-1 gap-3 sm:grid-cols-2">
                      <div className="flex flex-col gap-1.5">
                        <Label>
                          <T>Model</T>
                        </Label>
                        <Select
                          value={member.model}
                          onValueChange={(value) => {
                            if (value !== null) updateMember(index, { model: value });
                          }}
                        >
                          <SelectTrigger aria-label={gt`Model`}>
                            <SelectValue>{member.model || gt`No models`}</SelectValue>
                          </SelectTrigger>
                          <SelectPopup>
                            {candidate?.models.map((entry) => (
                              <SelectItem key={entry.slug} value={entry.slug}>
                                {entry.name}
                              </SelectItem>
                            ))}
                          </SelectPopup>
                        </Select>
                      </div>
                      {effortOptions.length === 0 ? null : (
                        <div className="flex flex-col gap-1.5">
                          <Label>
                            <T>Reasoning effort</T>
                          </Label>
                          <Select
                            value={member.effort === "" ? null : member.effort}
                            onValueChange={(value) => updateMember(index, { effort: value ?? "" })}
                          >
                            <SelectTrigger aria-label={gt`Reasoning effort`}>
                              <SelectValue>
                                {member.effort === "" ? gt`None` : member.effort}
                              </SelectValue>
                            </SelectTrigger>
                            <SelectPopup>
                              {effortOptions.map((option) => (
                                <SelectItem key={option.id} value={option.id}>
                                  {option.label}
                                </SelectItem>
                              ))}
                            </SelectPopup>
                          </Select>
                        </div>
                      )}
                    </div>
                    <div className="grid grid-cols-1 gap-3 sm:grid-cols-2">
                      <div className="flex flex-col gap-1.5">
                        <Label htmlFor={`${member.id}-tools`}>
                          <T>Tools (comma-separated)</T>
                        </Label>
                        <Input
                          id={`${member.id}-tools`}
                          value={member.tools.join(", ")}
                          placeholder={gt`Leave empty for none`}
                          onChange={(event) =>
                            updateMember(index, {
                              tools: event.target.value
                                .split(",")
                                .map((tool) => tool.trim())
                                .filter((tool) => tool !== ""),
                            })
                          }
                        />
                      </div>
                      <div className="flex flex-col gap-1.5">
                        <Label>
                          <T>Level</T>
                        </Label>
                        <Select
                          value={member.level}
                          onValueChange={(value) => updateMember(index, { level: value ?? 0 })}
                        >
                          <SelectTrigger aria-label={gt`Member level`}>
                            <SelectValue>{levelLabel(member.level)}</SelectValue>
                          </SelectTrigger>
                          <SelectPopup>
                            {[0, 1, 2, 3, 4].map((level) => (
                              <SelectItem key={level} value={level}>
                                {levelLabel(level)}
                              </SelectItem>
                            ))}
                          </SelectPopup>
                        </Select>
                      </div>
                    </div>
                    <div className="flex flex-col gap-1.5">
                      <Label htmlFor={`${member.id}-prompt`}>
                        <T>Prompt</T>
                      </Label>
                      <Textarea
                        id={`${member.id}-prompt`}
                        value={member.prompt}
                        onChange={(event) => updateMember(index, { prompt: event.target.value })}
                      />
                    </div>
                  </div>
                );
              })}
            </div>

            <Button variant="outline" onClick={addMember}>
              <PlusIcon className="size-4" />
              <T>Add member</T>
            </Button>

            {members.length === 0 ? null : (
              <div className="flex flex-col gap-1.5">
                <Label>
                  <T>Leader (optional)</T>
                </Label>
                <Select value={leader} onValueChange={(value) => setLeader(value)}>
                  <SelectTrigger aria-label={gt`Team leader`}>
                    <SelectValue>{leader === null ? gt`No leader` : leader}</SelectValue>
                  </SelectTrigger>
                  <SelectPopup>
                    <SelectItem value={null}>
                      <T>No leader</T>
                    </SelectItem>
                    {members.map((member) => (
                      <SelectItem key={member.id} value={member.id}>
                        {member.name.trim() === "" ? member.id : member.name}
                      </SelectItem>
                    ))}
                  </SelectPopup>
                </Select>
              </div>
            )}

            {problem === null ? null : (
              <p className="flex items-start gap-2 text-sm text-warning-foreground">
                <TriangleAlertIcon className="mt-0.5 size-4 shrink-0" aria-hidden="true" />
                {rosterProblemLabel(problem)}
              </p>
            )}
            {props.pendingHasNonTextContent ? (
              <p className="flex items-start gap-2 text-sm text-muted-foreground">
                <TriangleAlertIcon className="mt-0.5 size-4 shrink-0" aria-hidden="true" />
                <T>
                  Confirm is disabled because this message has attachments or context. Skip keeps
                  them on the single-player path.
                </T>
              </p>
            ) : null}
            {draftSaved ? (
              <p aria-live="polite" className="flex items-center gap-2 text-sm text-foreground">
                <CircleCheckIcon className="size-4" aria-hidden="true" />
                <T>Draft saved</T>
              </p>
            ) : null}
            {errorRow}
            <div className="flex flex-wrap items-center gap-2">
              <Button
                onClick={() => void confirm()}
                disabled={!canConfirm}
                aria-disabled={props.pendingHasNonTextContent ? true : undefined}
              >
                <T>Confirm team</T>
              </Button>
              <Button
                variant="outline"
                onClick={() => void saveDraft()}
                disabled={busy || props.loading}
              >
                <T>Save draft</T>
              </Button>
              <Button
                variant="outline"
                onClick={() => void skip()}
                disabled={busy || props.loading || parking || parkFailed}
              >
                <T>Skip</T>
              </Button>
              <Button variant="ghost" onClick={props.onCancel} disabled={busy}>
                <T>Cancel</T>
              </Button>
            </div>
          </>
        ) : (
          <div className="flex flex-col gap-4">
            <div className="flex items-center gap-2">
              <Button
                variant="ghost"
                size="icon"
                aria-label={gt`Back to setup choices`}
                disabled={discussing}
                onClick={() => setView("entries")}
              >
                <ArrowLeftIcon className="size-4" />
              </Button>
              <h2 className="text-base font-semibold text-foreground">
                <T>Discuss team roles with a local advisor</T>
              </h2>
            </div>
            <p className="text-sm text-muted-foreground">
              <T>
                Discussion is read-only. The advisor only proposes a roster draft and never runs
                your task or changes files. You can keep talking, then review and edit the draft
                before confirming.
              </T>
            </p>
            {readyAdvisorCandidates.length === 0 ? (
              <div
                role="alert"
                className="flex flex-col gap-3 rounded-xl border border-border bg-card px-4 py-3"
              >
                <p className="flex items-start gap-2 text-sm text-muted-foreground">
                  <TriangleAlertIcon className="mt-0.5 size-4 shrink-0" aria-hidden="true" />
                  <T>
                    No ready local agent is available for discussion yet. Manual setup and skip stay
                    available.
                  </T>
                </p>
                <div>
                  <Button variant="outline" size="sm" onClick={() => setView("entries")}>
                    <T>Back to setup choices</T>
                  </Button>
                </div>
              </div>
            ) : (
              <div className="grid grid-cols-1 gap-3 sm:grid-cols-2">
                <div className="flex flex-col gap-1.5">
                  <Label>
                    <T>Local advisor</T>
                  </Label>
                  <Select
                    value={selectedAdvisor?.instanceId ?? ""}
                    onValueChange={(value) => {
                      if (value === null) return;
                      setAdvisorInstance(value);
                      setAdvisorModel("");
                    }}
                  >
                    <SelectTrigger aria-label={gt`Local advisor`}>
                      <SelectValue>
                        {selectedAdvisor === null
                          ? gt`No ready advisor`
                          : (selectedAdvisor.name ?? selectedAdvisor.instanceId)}
                      </SelectValue>
                    </SelectTrigger>
                    <SelectPopup>
                      {readyAdvisorCandidates.map((candidate) => (
                        <SelectItem key={candidate.instanceId} value={candidate.instanceId}>
                          {candidate.name ?? candidate.instanceId}
                        </SelectItem>
                      ))}
                    </SelectPopup>
                  </Select>
                </div>
                <div className="flex flex-col gap-1.5">
                  <Label>
                    <T>Advisor model</T>
                  </Label>
                  <Select
                    value={selectedAdvisorModel?.slug ?? ""}
                    onValueChange={(value) => {
                      if (value !== null) setAdvisorModel(value);
                    }}
                  >
                    <SelectTrigger aria-label={gt`Advisor model`}>
                      <SelectValue>
                        {selectedAdvisorModel?.name ?? selectedAdvisorModel?.slug ?? gt`No models`}
                      </SelectValue>
                    </SelectTrigger>
                    <SelectPopup>
                      {selectedAdvisor?.models.map((model) => (
                        <SelectItem key={model.slug} value={model.slug}>
                          {model.name}
                        </SelectItem>
                      ))}
                    </SelectPopup>
                  </Select>
                </div>
              </div>
            )}

            {discussion.length === 0 ? null : (
              <ol
                role="log"
                aria-live="polite"
                aria-label={gt`Advisor conversation`}
                className="flex max-h-80 flex-col gap-2 overflow-y-auto rounded-xl border border-border bg-card p-3"
              >
                {discussion.map((turn) => (
                  <li
                    key={turn.id}
                    className={
                      turn.role === "user"
                        ? "self-end rounded-lg bg-accent px-3 py-2 text-sm text-foreground"
                        : "self-start rounded-lg bg-muted px-3 py-2 text-sm text-foreground"
                    }
                  >
                    <p className="text-xs font-medium text-muted-foreground">
                      {turn.role === "user" ? <T>You</T> : <T>Advisor</T>}
                    </p>
                    <p className="whitespace-pre-wrap break-words">{turn.text}</p>
                  </li>
                ))}
              </ol>
            )}

            {members.length === 0 ? null : (
              <div className="flex flex-col gap-2 rounded-xl border border-border bg-card px-4 py-3">
                <div className="flex items-center justify-between gap-2">
                  <p className="text-sm font-medium text-foreground">
                    <T>Roster draft</T>
                  </p>
                  <Button
                    variant="outline"
                    size="sm"
                    disabled={discussing}
                    onClick={() => setView("manual")}
                  >
                    <T>Review and edit draft</T>
                  </Button>
                </div>
                <ul className="flex flex-col gap-1.5">
                  {members.map((member) => {
                    const candidate =
                      props.candidates.find((entry) => entry.instanceId === member.instance) ??
                      null;
                    return (
                      <li key={member.id} className="flex flex-col gap-0.5">
                        <p className="text-sm text-foreground">
                          {member.name.trim() === "" ? member.id : member.name}
                          {leader === member.id ? (
                            <span className="ml-2 text-xs text-muted-foreground">
                              (<T>Leader</T>)
                            </span>
                          ) : null}
                        </p>
                        <p className="text-xs text-muted-foreground">
                          {member.role} <span aria-hidden="true">/</span>{" "}
                          {candidate?.name ?? member.instance} <span aria-hidden="true">/</span>{" "}
                          {member.model} <span aria-hidden="true">/</span> <T>Level</T>{" "}
                          {member.level}
                        </p>
                      </li>
                    );
                  })}
                </ul>
                <p className="text-xs text-muted-foreground">
                  <T>
                    This is only a draft. Nothing runs until you review it and confirm the team.
                  </T>
                </p>
              </div>
            )}

            {discussionError === null ? null : (
              <p role="alert" className="flex items-start gap-2 text-sm text-destructive">
                <CircleAlertIcon className="mt-0.5 size-4 shrink-0" aria-hidden="true" />
                {discussionError}
              </p>
            )}

            {readyAdvisorCandidates.length === 0 ? null : (
              <form
                onSubmit={(event) => {
                  event.preventDefault();
                  void submitDiscussion();
                }}
                className="flex flex-col gap-2"
              >
                <Label htmlFor="team-advisor-message">
                  <T>Message the advisor</T>
                </Label>
                <Textarea
                  id="team-advisor-message"
                  value={discussionMessage}
                  onChange={(event) => {
                    const value = event.target.value;
                    setDiscussionMessage(value);
                    if (value.trim() === "") {
                      discussRequestIdRef.current = null;
                    } else if (discussRequestIdRef.current === null) {
                      discussRequestIdRef.current = newDeskRequestId();
                    }
                  }}
                  onKeyDown={(event) => {
                    if (
                      event.key === "Enter" &&
                      !event.shiftKey &&
                      !event.nativeEvent.isComposing
                    ) {
                      event.preventDefault();
                      void submitDiscussion();
                    }
                  }}
                  rows={3}
                  disabled={discussing || props.loading}
                  placeholder={gt`Describe the roles you need, or ask the advisor to adjust the draft.`}
                />
                <div className="flex flex-wrap items-center justify-between gap-2">
                  <Button
                    type="button"
                    variant="ghost"
                    onClick={props.onCancel}
                    disabled={busy || discussing}
                  >
                    <T>Cancel</T>
                  </Button>
                  <Button
                    type="submit"
                    disabled={
                      discussing ||
                      props.loading ||
                      selectedAdvisor === null ||
                      selectedAdvisorModel === null ||
                      discussionMessage.trim() === ""
                    }
                  >
                    <SendIcon className="size-4" aria-hidden="true" />
                    {discussing ? <T>Asking advisor...</T> : <T>Ask advisor</T>}
                  </Button>
                </div>
              </form>
            )}
          </div>
        )}
        {view === "manual" ? null : errorRow}
      </div>
    </section>
  );
}
