import ChatMarkdown from "../ChatMarkdown";
import { useAtomValue } from "@effect/atom-react";
import { BotIcon, CirclePauseIcon, TerminalSquareIcon } from "lucide-react";
import { T, useGT } from "gt-react";
import { useEffect, useLayoutEffect, useRef, useState } from "react";
import { Atom, AsyncResult } from "effect/reactivity";

import type { DeskTaskSnapshot, EnvironmentId, ProjectId, Roster } from "@t3tools/contracts";
import { Button } from "~/components/ui/button";
import { cn, randomUUID } from "~/lib/utils";
import type { serverEnvironment } from "~/state/server";

import {
  appendDeskEvents,
  deskTimelineRows,
  EMPTY_DESK_EVENT_LOG,
  isPrivateToolLogEvent,
  mergeRunDeltas,
  rosterMember,
  type DeskEventLog,
  type DeskTimelineRow,
} from "./Timeline";

export type TeamConversationProps = {
  readonly environmentId: EnvironmentId;
  readonly projectId: ProjectId;
  readonly room: string;
  readonly roster: Roster;
  readonly tasks: ReadonlyArray<DeskTaskSnapshot>;
  /** The C12 desk subscription family; the cursor below drives seq replay on gaps. */
  readonly onRefreshTasks: () => void;
  readonly deskEventsAtom: typeof serverEnvironment.deskEvents;
  /** The member highlighted in the left panel; a timeline click locates a member there. */
  readonly highlightedMemberId: string | null;
  readonly onLocateMember: (memberId: string | null) => void;
};

function memberName(roster: Roster, memberId: string): string {
  return rosterMember(roster, memberId)?.name ?? memberId;
}

function reasonLabel(reason: string) {
  switch (reason) {
    case "mention":
      return <T>Mentioned you</T>;
    case "ready":
      return <T>Ready for you</T>;
    case "review":
      return <T>Please review</T>;
    case "progress":
      return <T>Progress update</T>;
    case "task":
      return <T>Task</T>;
    default:
      return null;
  }
}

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

function noticeLabel(notice: DeskTimelineRow & { readonly kind: "notice" }) {
  switch (notice.notice) {
    case "pause":
      return <T>Team paused</T>;
    case "summary":
      return <T>All tasks accepted</T>;
    case "assign":
      return <T>Task reassigned</T>;
    case "archived":
      return <T>Member thread archived</T>;
    case "approve":
      return <T>Approval granted</T>;
  }
}

/**
 * The team conversation: the C12 desk event stream projected in seq order. The cursor stays
 * at 0, so every reconnect replays the room's whole log and mergeEvents dedupes the overlap:
 * no disconnect can miss or duplicate an event. The derived atom consumes every stream value
 * (a render effect would only see the latest one after a burst replay).
 */
export default function TeamConversation(props: TeamConversationProps) {
  const gt = useGT();
  const [showToolLogs, setShowToolLogs] = useState(false);
  const scrollRef = useRef<HTMLDivElement | null>(null);
  const stickToBottomRef = useRef(true);
  // A mount-unique cursor key (the server drops unknown cursor fields when decoding) forces a
  // fresh full replay for every mount, so a remount never reuses a stale subscription.
  const [subscriptionKey] = useState(() => randomUUID());

  const eventsAtom = props.deskEventsAtom({
    environmentId: props.environmentId,
    input: {
      projectId: props.projectId,
      room: props.room,
      after: 0,
      key: subscriptionKey,
    } as Parameters<typeof props.deskEventsAtom>[0]["input"],
  });
  const [logView] = useState(() => {
    let current: DeskEventLog = EMPTY_DESK_EVENT_LOG;
    const log = Atom.make<DeskEventLog>(current);
    // The sync computation returns nothing, so it evaluates once and registers exactly one
    // subscription; the accumulated log lives in its own atom the view reads below.
    const sync = Atom.make((get) => {
      get.subscribe(eventsAtom, (result) => {
        if (AsyncResult.isSuccess(result)) {
          current = appendDeskEvents(current, [result.value]);
          get.set(log, current);
        }
      });
    });
    return { sync, log };
  });
  useAtomValue(logView.sync);
  const log = useAtomValue(logView.log);
  const eventsResult = useAtomValue(eventsAtom);

  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- keeps the view pinned to the newest row while the user is at the bottom; scrollback preserves the reading position
  useLayoutEffect(() => {
    const element = scrollRef.current;
    if (element !== null && stickToBottomRef.current) {
      element.scrollTop = element.scrollHeight;
    }
  });

  const events = log.events;
  // The reply and its task transition commit together, after the original post receipt.
  const lastReply = events.findLast((event) => event.kind === "reply")?.seq ?? 0;
  const refreshed = useRef(0);
  const { onRefreshTasks } = props;
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- refresh the shared server snapshot once per terminal event batch, including reconnect replay
  useEffect(() => {
    if (lastReply <= refreshed.current) return;
    refreshed.current = lastReply;
    onRefreshTasks();
  }, [lastReply, onRefreshTasks]);
  const toolLogCount = events.reduce(
    (count, event) => count + (isPrivateToolLogEvent(event) ? 1 : 0),
    0,
  );
  const visibleEvents = showToolLogs
    ? events
    : events.filter((event) => !isPrivateToolLogEvent(event));
  const rows = mergeRunDeltas(deskTimelineRows(visibleEvents, props.tasks));
  const waiting = !AsyncResult.isSuccess(eventsResult);
  const offline = waiting && events.length === 0;

  const locate = (memberId: string | null) => () => props.onLocateMember(memberId);

  return (
    <div className="flex min-h-0 flex-1 flex-col overflow-hidden">
      <div
        ref={scrollRef}
        role="log"
        aria-label={gt`Team conversation`}
        aria-live="polite"
        onScroll={() => {
          const element = scrollRef.current;
          if (element !== null) {
            stickToBottomRef.current =
              element.scrollHeight - element.scrollTop - element.clientHeight < 24;
          }
        }}
        className="flex flex-1 flex-col gap-3 overflow-y-auto px-6 py-6 scrollbar-gutter-both"
      >
        {offline ? (
          <p className="flex items-center gap-2 text-sm text-muted-foreground">
            <CirclePauseIcon className="size-4" aria-hidden="true" />
            <T>Reconnecting to the team…</T>
          </p>
        ) : rows.length === 0 ? (
          <p className="text-sm text-muted-foreground">
            {waiting ? <T>Loading messages…</T> : <T>No messages yet.</T>}
          </p>
        ) : (
          rows.map((row) => {
            switch (row.kind) {
              case "message": {
                const member =
                  row.sender === "you" ? null : rosterMember(props.roster, row.sender.memberId);
                const name =
                  row.sender === "you" ? null : memberName(props.roster, row.sender.memberId);
                return (
                  <div
                    key={row.eventId}
                    data-event-id={row.eventId}
                    data-event-ids={row.eventIds.join(" ")}
                    className={cn(
                      "flex flex-col gap-1",
                      member !== null &&
                        row.sender !== "you" &&
                        props.highlightedMemberId === member.id &&
                        "rounded-xl ring-2 ring-ring",
                    )}
                  >
                    <p className="flex items-center gap-2 text-xs font-medium text-muted-foreground">
                      {row.sender === "you" ? (
                        <button
                          type="button"
                          className="rounded px-0.5 text-left hover:underline focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring"
                          onClick={locate(null)}
                        >
                          <T>You</T>
                        </button>
                      ) : (
                        <button
                          type="button"
                          aria-label={gt`Locate ${name}`}
                          className="rounded px-0.5 text-left hover:underline focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring"
                          onClick={locate(member?.id ?? null)}
                        >
                          {name}
                          {member === null ? null : (
                            <span className="ml-1 font-normal">{member.role}</span>
                          )}
                        </button>
                      )}
                      {row.route === null ? null : (
                        <span className="flex items-center gap-1 text-muted-foreground">
                          <BotIcon className="size-3.5" aria-hidden="true" />
                          {reasonLabel(row.route)}
                        </span>
                      )}
                      {row.taskState === null ? null : (
                        <span className="flex items-center gap-1 text-muted-foreground">
                          {taskStateLabel(row.taskState)}
                        </span>
                      )}
                      {row.artifact === null ? null : (
                        <span className="truncate text-muted-foreground">{row.artifact}</span>
                      )}
                    </p>
                    {row.sender === "you" ? (
                      <p className="whitespace-pre-wrap break-words rounded-xl border border-border bg-card px-4 py-3 text-sm text-foreground">
                        {row.text}
                      </p>
                    ) : (
                      <div className="min-w-0 overflow-x-auto break-words rounded-xl border border-border bg-card px-5 py-4 text-sm leading-7 text-foreground [&_table]:w-full [&_th]:bg-muted/60 [&_tbody_tr:nth-child(even)]:bg-muted/20">
                        <ChatMarkdown cwd={undefined} text={row.text} />
                      </div>
                    )}
                    {row.replyTo === null ? null : (
                      <p className="text-xs text-muted-foreground">
                        <T>In reply to a previous message</T>
                      </p>
                    )}
                  </div>
                );
              }
              case "handoff": {
                const sender = rosterMember(props.roster, row.senderId);
                const target = rosterMember(props.roster, row.targetId);
                const highlighted =
                  props.highlightedMemberId !== null &&
                  (props.highlightedMemberId === row.senderId ||
                    props.highlightedMemberId === row.targetId);
                return (
                  <div
                    key={row.eventId}
                    data-event-id={row.eventId}
                    className={cn(
                      "flex flex-col gap-1",
                      highlighted && "rounded-xl ring-2 ring-ring",
                    )}
                  >
                    <p className="flex items-center gap-2 text-xs font-medium text-muted-foreground">
                      <button
                        type="button"
                        aria-label={gt`Locate ${sender?.name ?? row.senderId}`}
                        className="rounded px-0.5 hover:underline focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring"
                        onClick={locate(row.senderId)}
                      >
                        {sender?.name ?? row.senderId}
                      </button>
                      <span aria-hidden="true">→</span>
                      <button
                        type="button"
                        aria-label={gt`Locate ${target?.name ?? row.targetId}`}
                        className="rounded px-0.5 hover:underline focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring"
                        onClick={locate(row.targetId)}
                      >
                        {target?.name ?? row.targetId}
                      </button>
                      <span className="text-muted-foreground">{reasonLabel(row.reason)}</span>
                    </p>
                    <div className="min-w-0 overflow-x-auto break-words rounded-xl border border-border bg-card px-5 py-4 text-sm leading-7 text-foreground [&_table]:w-full [&_th]:bg-muted/60 [&_tbody_tr:nth-child(even)]:bg-muted/20">
                      <ChatMarkdown cwd={undefined} text={row.text} />
                    </div>
                  </div>
                );
              }
              case "notice":
                return (
                  <p
                    key={row.eventId}
                    data-event-id={row.eventId}
                    className="flex items-center gap-2 text-xs text-muted-foreground"
                  >
                    <CirclePauseIcon className="size-3.5" aria-hidden="true" />
                    {noticeLabel(row)}
                  </p>
                );
              case "tool-log":
                return (
                  <p
                    key={row.eventId}
                    data-event-id={row.eventId}
                    className="flex items-center gap-2 text-xs text-muted-foreground"
                  >
                    <TerminalSquareIcon className="size-3.5 shrink-0" aria-hidden="true" />
                    {row.memberId === null ? <T>Tool log</T> : <T>Tool log</T>}
                    {row.memberId === null ? null : (
                      <span>{memberName(props.roster, row.memberId)}</span>
                    )}
                    <span className="truncate">{row.text}</span>
                  </p>
                );
            }
          })
        )}
      </div>
      {toolLogCount === 0 ? null : (
        <div className="flex justify-center border-t border-border px-4 py-1.5">
          <Button variant="ghost" size="sm" onClick={() => setShowToolLogs((current) => !current)}>
            {showToolLogs ? <T>Hide member tool logs</T> : <T>Show member tool logs</T>}
          </Button>
        </div>
      )}
    </div>
  );
}
