import * as Schema from "effect/Schema";

/** A directed handoff's kind: only these wake a member; progress is display-only. */
export type HandoffKind = "mention" | "ready" | "review" | "progress";

/** Server-accumulated auto-relay cap; reaching it pauses the chain for user intervention. */
export const DEFAULT_RELAY_CAP = 4;

export function wake(kind: string, depth: number, cap: number, seen: boolean) {
  return !seen && depth >= 0 && depth < cap && ["mention", "ready", "review"].includes(kind);
}

/**
 * The structured `yc_event` body for one directed handoff. It carries only the
 * target/sender ids, the curated text, the reply link, and the relay depth: never
 * the sender's private thread content, tokens, or tool logs.
 */
export const HandoffEventBody = Schema.Struct({
  type: Schema.Literal("handoff"),
  kind: Schema.Literals(["mention", "ready", "review", "progress"]),
  target: Schema.String,
  sender: Schema.String,
  text: Schema.String,
  replyTo: Schema.NullOr(Schema.String),
  depth: Schema.Int,
});
export type HandoffEventBody = typeof HandoffEventBody.Type;

const encodeHandoffEventCodec = Schema.encodeSync(HandoffEventBody);
const decodeHandoffEventCodec = Schema.decodeUnknownSync(HandoffEventBody);

export const encodeHandoffEvent = (body: HandoffEventBody): string =>
  JSON.stringify(encodeHandoffEventCodec(body));

export const decodeHandoffEvent = (raw: string): HandoffEventBody | null => {
  try {
    return decodeHandoffEventCodec(JSON.parse(raw));
  } catch {
    return null;
  }
};

/** Deterministic event id, namespaced by the idempotency key and scoped by workspace+room in TeamStore. */
export const handoffEventId = (clientRequestId: string): string =>
  `handoff:${encodeURIComponent(clientRequestId)}`;

/** Delivery rows use their own namespace so the delivery event never collides with the handoff event. */
export const handoffDeliveryMessageId = (clientRequestId: string): string =>
  `deliver:${encodeURIComponent(clientRequestId)}`;
