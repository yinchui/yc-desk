import { useAtomValue } from "@effect/atom-react";
import { PanelLeftCloseIcon, PanelLeftIcon, PauseIcon, UsersIcon, XIcon } from "lucide-react";
import { useEffect, useRef, useState } from "react";
import { T, useGT } from "gt-react";

import type { DeskEvent, DeskPostBody, EnvironmentId, ProjectId, Roster } from "@t3tools/contracts";
import { AsyncResult } from "effect/reactivity";
import { Button } from "~/components/ui/button";
import { Textarea } from "~/components/ui/textarea";
import { cn } from "~/lib/utils";
import { serverEnvironment } from "~/state/server";

import {
  type DeskCandidate,
  type DeskCandidateAvailability,
  type DeskCommandOutcome,
} from "./SetupView";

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
  readonly deskPost: (body: DeskPostBody) => Promise<DeskCommandOutcome>;
  readonly onSwitchSolo: () => void;
  readonly onReconfigure: () => void;
};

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

type EventRow =
  | { readonly kind: "message"; readonly id: string; readonly by: string; readonly text: string }
  | {
      readonly kind: "handoff";
      readonly id: string;
      readonly from: string;
      readonly to: string;
      readonly text: string;
    }
  | { readonly kind: "notice"; readonly id: string; readonly label: string };

function eventRow(event: DeskEvent): EventRow | null {
  const body =
    typeof event.body === "object" && event.body !== null && !Array.isArray(event.body)
      ? (event.body as Record<string, unknown>)
      : null;
  if (body === null) return null;
  switch (body.type) {
    case "delivery":
      return typeof body.text === "string"
        ? { kind: "message", id: event.id, by: "user", text: body.text }
        : null;
    case "handoff":
      return {
        kind: "handoff",
        id: event.id,
        from: typeof body.sender === "string" ? body.sender : "",
        to: typeof body.target === "string" ? body.target : "",
        text: typeof body.text === "string" ? body.text : "",
      };
    case "pause":
      return { kind: "notice", id: event.id, label: "pause" };
    case "summary":
      return { kind: "notice", id: event.id, label: "summary" };
    case "assign":
      return { kind: "notice", id: event.id, label: "assign" };
    case "thread-archived":
      return { kind: "notice", id: event.id, label: "archived" };
    default:
      return null;
  }
}

function noticeLabel(kind: string) {
  switch (kind) {
    case "pause":
      return <T>Team paused</T>;
    case "summary":
      return <T>All tasks accepted</T>;
    case "assign":
      return <T>Task reassigned</T>;
    case "archived":
      return <T>Member thread archived</T>;
    default:
      return null;
  }
}

export default function TeamShell(props: TeamShellProps) {
  const gt = useGT();
  const [panelExpanded, setPanelExpanded] = useState(true);
  const [draftText, setDraftText] = useState("");
  const [sending, setSending] = useState(false);
  // Synchronous in-flight latch: two Enter presses in one frame must not double-post.
  const sendingRef = useRef(false);
  const [error, setError] = useState<string | null>(null);
  const toggleRef = useRef<HTMLButtonElement | null>(null);

  // The C12 subscription atom exposes the newest event of the replay; the shell keeps
  // the conversation in order. `cursor` re-subscribes from the last contiguous seq when a
  // batched render skipped events; `key` only distinguishes the client-side subscription
  // (the server drops unknown cursor fields when decoding).
  const [cursor, setCursor] = useState<{ readonly after: number; readonly attempt: number }>({
    after: 0,
    attempt: 0,
  });
  const [events, setEvents] = useState<ReadonlyArray<DeskEvent>>([]);
  const lastSeqRef = useRef(0);
  const gapHandledRef = useRef<{ readonly after: number; readonly attempt: number } | null>(null);
  const eventsResult = useAtomValue(
    props.deskEventsAtom({
      environmentId: props.environmentId,
      input: {
        projectId: props.projectId,
        room: props.room,
        after: cursor.after,
        ...(cursor.attempt > 0 ? { key: cursor.attempt } : {}),
      } as Parameters<typeof props.deskEventsAtom>[0]["input"],
    }),
  );
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- accumulates the desk event stream into the conversation and re-subscribes from the last seq when a batched render skipped events
  useEffect(() => {
    // A live subscription keeps `waiting: true` between events; the value is already settled.
    if (!AsyncResult.isSuccess(eventsResult)) return;
    const event = eventsResult.value;
    if (event.seq <= lastSeqRef.current) return;
    if (event.seq > lastSeqRef.current + 1) {
      const handled = gapHandledRef.current;
      if (handled !== null && handled.after === lastSeqRef.current) return;
      gapHandledRef.current = { after: lastSeqRef.current, attempt: cursor.attempt };
      setCursor({ after: lastSeqRef.current, attempt: cursor.attempt + 1 });
      return;
    }
    gapHandledRef.current = null;
    lastSeqRef.current = event.seq;
    setEvents((previous) => [...previous, event]);
  }, [eventsResult, cursor]);
  const eventsWaiting = !AsyncResult.isSuccess(eventsResult) && events.length === 0;
  const rows = events.map(eventRow).filter((row) => row !== null);
  const collapsePanel = () => {
    setPanelExpanded(false);
    // Focus returns to the toggle that stays mounted in the conversation header.
    toggleRef.current?.focus();
  };

  const submit = async () => {
    const text = draftText.trim();
    if (text === "" || sending || sendingRef.current) return;
    sendingRef.current = true;
    setSending(true);
    setError(null);
    const outcome = await props.deskPost({ text, to: [], auto: true });
    sendingRef.current = false;
    setSending(false);
    if (outcome.ok) {
      setDraftText("");
    } else {
      setError(outcome.message);
    }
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
              return (
                <li
                  key={member.id}
                  className="rounded-xl border border-border bg-background/60 px-3 py-2"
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
                  <p
                    className={cn(
                      "mt-1 flex items-center gap-1.5 text-xs text-muted-foreground",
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
                </li>
              );
            })}
          </ul>
        </div>
        <div className="mt-auto flex flex-col gap-2 border-t border-border pt-3">
          <Button variant="outline" size="sm" onClick={props.onSwitchSolo}>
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
            <T>Team conversation</T>
          </h1>
        </header>

        <div className="flex min-h-0 flex-1 justify-center overflow-y-auto scrollbar-gutter-both">
          <div
            role="log"
            aria-label={gt`Team conversation`}
            aria-live="polite"
            className="flex w-full max-w-[900px] flex-col gap-3 px-6 py-6"
          >
            {eventsWaiting ? (
              <p className="text-sm text-muted-foreground">
                <T>Loading messages…</T>
              </p>
            ) : rows.length === 0 ? (
              <p className="text-sm text-muted-foreground">
                <T>No messages yet.</T>
              </p>
            ) : (
              rows.map((row) => (
                <div key={row.id}>
                  {row.kind === "message" ? (
                    <div className="flex flex-col gap-1">
                      <p className="text-xs font-medium text-muted-foreground">
                        <T>You</T>
                      </p>
                      <p className="whitespace-pre-wrap break-words rounded-xl border border-border bg-card px-4 py-3 text-sm text-foreground">
                        {row.text}
                      </p>
                    </div>
                  ) : row.kind === "handoff" ? (
                    <div className="flex flex-col gap-1">
                      <p className="text-xs font-medium text-muted-foreground">
                        {row.from} → {row.to}
                      </p>
                      <p className="whitespace-pre-wrap break-words rounded-xl border border-border bg-card px-4 py-3 text-sm text-foreground">
                        {row.text}
                      </p>
                    </div>
                  ) : (
                    <p className="flex items-center gap-2 text-xs text-muted-foreground">
                      <PauseIcon className="size-3.5" aria-hidden="true" />
                      {noticeLabel(row.label)}
                    </p>
                  )}
                </div>
              ))
            )}
          </div>
        </div>

        <div className="flex justify-center border-t border-border px-4 py-3">
          <form
            className="flex w-full max-w-[900px] flex-col gap-2 rounded-2xl border border-border bg-card p-3 shadow-md"
            onSubmit={(event) => {
              event.preventDefault();
              void submit();
            }}
          >
            <Textarea
              aria-label={gt`Message the team`}
              value={draftText}
              disabled={sending}
              onChange={(event) => setDraftText(event.target.value)}
              onKeyDown={(event) => {
                if (event.key === "Enter" && !event.shiftKey) {
                  event.preventDefault();
                  void submit();
                }
              }}
            />
            <div className="flex items-center justify-between gap-2">
              <p className="text-xs text-muted-foreground">
                <T>Smart routing picks the members.</T>
              </p>
              <Button type="submit" disabled={sending || draftText.trim() === ""}>
                <T>Send</T>
              </Button>
            </div>
            {error === null ? null : (
              <p role="alert" className="text-sm text-destructive">
                {error}
              </p>
            )}
          </form>
        </div>
      </main>
    </div>
  );
}
