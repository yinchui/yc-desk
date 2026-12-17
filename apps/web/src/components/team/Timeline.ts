import type { DeskEvent, DeskTaskSnapshot, Roster } from "@t3tools/contracts";

/**
 * C14 team timeline core: dedupe by id (the later value wins), then order by seq ascending.
 * A reconnect that replays the same window and a live append overlap on the boundary, so
 * every merge is idempotent: no event appears twice and the newest body for one id sticks.
 */
export function mergeEvents<T extends { seq: number; id: string }>(
  a: readonly T[],
  b: readonly T[],
): T[] {
  return [...new Map([...a, ...b].map((x) => [x.id, x] as const)).values()].sort(
    (x, y) => x.seq - y.seq,
  );
}

/**
 * Memory bound for the accumulated event log. The replay cursor is the seq high water, not
 * the retained array, so dropping the oldest rows never triggers a refetch loop.
 */
const MAX_TEAM_EVENTS = 1000;

// ── Timeline projection ────────────────────────────────────────────────────────────────

/** The sender of one rendered row: the local user, or a roster member by stable id. */
export type DeskRowSender = "you" | { readonly memberId: string };

/** Handoff kinds wake the target member; `progress` is display-only. */
const DESK_HANDOFF_KINDS: ReadonlySet<string> = new Set(["mention", "ready", "review", "progress"]);

export type DeskMessageRow = {
  readonly kind: "message";
  readonly seq: number;
  readonly eventId: string;
  /** Every event id folded into this row; run-delta merging keeps each one addressable. */
  readonly eventIds: readonly string[];
  readonly sender: DeskRowSender;
  readonly text: string;
  readonly replyTo: string | null;
  /** Routing reason: "task", or null for plain user messages. */
  readonly route: string | null;
  readonly taskId: string | null;
  readonly taskState: string | null;
  readonly artifact: string | null;
  /** Shared run id for streaming deltas; rows with the same run merge into one message. */
  readonly run: string | null;
};

export type DeskHandoffRow = {
  readonly kind: "handoff";
  readonly seq: number;
  readonly eventId: string;
  readonly senderId: string;
  readonly targetId: string;
  readonly text: string;
  readonly reason: string;
  readonly replyTo: string | null;
};

export type DeskNoticeRow = {
  readonly kind: "notice";
  readonly seq: number;
  readonly eventId: string;
  readonly notice: "pause" | "summary" | "assign" | "archived" | "approve";
  readonly detail: string | null;
};

export type DeskToolLogRow = {
  readonly kind: "tool-log";
  readonly seq: number;
  readonly eventId: string;
  readonly memberId: string | null;
  readonly text: string;
};

export type DeskTimelineRow = DeskMessageRow | DeskHandoffRow | DeskNoticeRow | DeskToolLogRow;

const bodyRecord = (event: DeskEvent): Record<string, unknown> | null => {
  const body = event.body;
  return typeof body === "object" && body !== null && !Array.isArray(body)
    ? (body as Record<string, unknown>)
    : null;
};

const bodyString = (record: Record<string, unknown>, key: string): string | null =>
  typeof record[key] === "string" ? (record[key] as string) : null;

/**
 * Members' private tool logs never enter the public event log on the server (tokens and
 * native login state are filtered there); the client still hides any tool-log shaped row by
 * default as a defensive layer, behind the "show tools" toggle.
 */
export function isPrivateToolLogEvent(event: DeskEvent): boolean {
  if (event.kind === "tool-log") return true;
  const record = bodyRecord(event);
  return record !== null && (record.type === "tool-log" || record.type === "tool");
}

/** The roster member by id, or null. Display names come from the confirmed roster only. */
export function rosterMember(roster: Roster, id: string | null) {
  return id === null ? null : (roster.members.find((member) => member.id === id) ?? null);
}

/** Resolves one delivery event's sender without trusting display names from the wire. */
function deliverySender(
  message: string,
  createdBy: unknown,
  task: DeskTaskSnapshot | null,
): DeskRowSender | null {
  if (message.startsWith("post:")) return "you";
  if (message.startsWith("task:") && task !== null) return { memberId: task.member };
  // Member relay deliveries carry their handoff event above; only user-authored rows remain.
  if (createdBy === "user") return "you";
  return null;
}

/**
 * Projects the merged event log into display rows. A handoff delivery row folds into its
 * handoff event (same clientRequestId suffix), so a member message renders once with its
 * sender, target, reason and reply link. Task deliveries resolve the member from the room's
 * task snapshot; every row keeps its original event id.
 */
export function deskTimelineRows(
  events: readonly DeskEvent[],
  tasks: ReadonlyArray<DeskTaskSnapshot>,
): readonly DeskTimelineRow[] {
  const taskById = new Map(tasks.map((task) => [task.id, task]));
  const handoffBySuffix = new Map<string, DeskEvent>();
  for (const event of events) {
    const record = bodyRecord(event);
    if (record !== null && record.type === "handoff") {
      handoffBySuffix.set(event.id.slice("handoff:".length), event);
    }
  }
  const rows: DeskTimelineRow[] = [];
  for (const event of events) {
    const record = bodyRecord(event);
    if (record === null) continue;
    switch (record.type) {
      case "reply": {
        const memberId = bodyString(record, "member");
        if (!memberId) continue;
        const taskId = bodyString(record, "taskId");
        rows.push({
          kind: "message",
          seq: event.seq,
          eventId: event.id,
          eventIds: [event.id],
          sender: { memberId },
          text: bodyString(record, "text") ?? "",
          replyTo: null,
          route: null,
          taskId,
          taskState: taskId ? (taskById.get(taskId)?.state ?? null) : null,
          artifact: null,
          run: bodyString(record, "run"),
        });
        continue;
      }
      case "post": {
        rows.push({
          kind: "message",
          seq: event.seq,
          eventId: event.id,
          eventIds: [event.id],
          sender: "you",
          text: bodyString(record, "text") ?? "",
          replyTo: null,
          route: null,
          taskId: null,
          taskState: null,
          artifact: null,
          run: null,
        });
        continue;
      }
      case "handoff": {
        const reason = bodyString(record, "kind") ?? "";
        rows.push({
          kind: "handoff",
          seq: event.seq,
          eventId: event.id,
          senderId: bodyString(record, "sender") ?? "",
          targetId: bodyString(record, "target") ?? "",
          text: bodyString(record, "text") ?? "",
          reason: DESK_HANDOFF_KINDS.has(reason) ? reason : "mention",
          replyTo: bodyString(record, "replyTo"),
        });
        continue;
      }
      case "delivery": {
        const message = bodyString(record, "message") ?? event.id;
        if (message.startsWith("deliver:")) {
          // The handoff event above is the member message; its delivery row folds in.
          if (handoffBySuffix.has(message.slice("deliver:".length))) continue;
        }
        const task = message.startsWith("task:")
          ? (taskById.get(message.slice("task:".length)) ?? null)
          : null;
        const sender = deliverySender(message, record.createdBy, task);
        if (sender === null) continue;
        rows.push({
          kind: "message",
          seq: event.seq,
          eventId: event.id,
          eventIds: [event.id],
          sender,
          text: bodyString(record, "text") ?? "",
          replyTo: null,
          route: task === null ? null : "task",
          taskId: task?.id ?? null,
          taskState: task?.state ?? null,
          artifact: task?.artifact ?? null,
          run: bodyString(record, "run"),
        });
        continue;
      }
      case "pause":
        rows.push({
          kind: "notice",
          seq: event.seq,
          eventId: event.id,
          notice: "pause",
          detail: null,
        });
        continue;
      case "summary":
        rows.push({
          kind: "notice",
          seq: event.seq,
          eventId: event.id,
          notice: "summary",
          detail: null,
        });
        continue;
      case "assign": {
        const from = bodyString(record, "from");
        const to = bodyString(record, "to");
        rows.push({
          kind: "notice",
          seq: event.seq,
          eventId: event.id,
          notice: "assign",
          detail: from !== null && to !== null ? `${from}\u0000${to}` : null,
        });
        continue;
      }
      case "thread-archived":
        rows.push({
          kind: "notice",
          seq: event.seq,
          eventId: event.id,
          notice: "archived",
          detail: bodyString(record, "member"),
        });
        continue;
      case "tool-log":
      case "tool":
        rows.push({
          kind: "tool-log",
          seq: event.seq,
          eventId: event.id,
          memberId: bodyString(record, "member"),
          text: bodyString(record, "text") ?? "",
        });
        continue;
      default:
        break;
    }
    if (event.id.startsWith("approve:")) {
      rows.push({
        kind: "notice",
        seq: event.seq,
        eventId: event.id,
        notice: "approve",
        detail: bodyString(record, "taskId"),
      });
    }
  }
  return rows.sort((a, b) => a.seq - b.seq);
}

/**
 * Folds streaming delta rows that share one run into the first row of that run: the text
 * concatenates and every original event id stays individually addressable in `eventIds`.
 */
export function mergeRunDeltas(rows: readonly DeskTimelineRow[]): readonly DeskTimelineRow[] {
  const merged: DeskTimelineRow[] = [];
  const runIndex = new Map<string, number>();
  for (const row of rows) {
    if (row.kind !== "message" || row.run === null) {
      merged.push(row);
      continue;
    }
    const existing = runIndex.get(row.run);
    if (existing === undefined) {
      runIndex.set(row.run, merged.length);
      merged.push(row);
      continue;
    }
    const first = merged[existing];
    if (first === undefined || first.kind !== "message") {
      merged.push(row);
      continue;
    }
    merged[existing] = {
      ...first,
      text: first.text === row.text ? first.text : `${first.text}\n${row.text}`,
      eventIds: [...first.eventIds, row.eventId],
    };
  }
  return merged;
}

// ── Event-log accumulation ───────────────────────────────────────────────────────────────

export type DeskEventLog = {
  readonly events: readonly DeskEvent[];
  /** The highest seq retained; the replay cursor resubscribes from here on a gap. */
  readonly lastSeq: number;
};

export const EMPTY_DESK_EVENT_LOG: DeskEventLog = { events: [], lastSeq: 0 };

/**
 * Merges a replayed or live batch into the log: dedupe by id, order by seq, and drop the
 * oldest rows beyond the cap. `lastSeq` is the max seq of the input rows, so a resubscribe
 * from the cap boundary cannot double events.
 */
export function appendDeskEvents(
  log: DeskEventLog,
  incoming: readonly DeskEvent[],
  cap: number = MAX_TEAM_EVENTS,
): DeskEventLog {
  if (incoming.length === 0) return log;
  const merged = mergeEvents(log.events, incoming);
  const lastSeq = Math.max(log.lastSeq, ...incoming.map((event) => event.seq));
  return {
    events: merged.length > cap ? merged.slice(merged.length - cap) : merged,
    lastSeq,
  };
}
