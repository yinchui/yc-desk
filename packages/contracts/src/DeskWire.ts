import * as Schema from "effect/Schema";

import { DeskRoster } from "./DeskTeam.ts";
import { ModelSelection } from "./modelSelection.ts";

/**
 * C12 scope gate: only the identified local desktop, holding the required
 * authorization, addressing exactly the authenticated workspace, is admitted.
 * `requested` is the workspace a command body names (or `actual` when absent).
 */
export function acceptScope(local: boolean, allowed: boolean, actual: string, requested: string) {
  return local && allowed && actual === requested;
}

export const DeskAction = Schema.Literals([
  "draft",
  "choose",
  "post",
  "assign",
  "approve",
  "policy",
  "stop",
  "resume",
  "review",
]);
export type DeskAction = typeof DeskAction.Type;

const scope = { projectId: Schema.String, room: Schema.String };

/** Replay cursor: every event with seq > after, scoped to the authenticated workspace + room. */
export const DeskCursor = Schema.Struct({ ...scope, after: Schema.Number });

export const DeskCommand = Schema.Struct({
  ...scope,
  requestId: Schema.String,
  revision: Schema.Number,
  action: DeskAction,
  body: Schema.Json,
});
export const DeskReceipt = Schema.Struct({ id: Schema.String, revision: Schema.Number });
export const DeskEvent = Schema.Struct({
  ...scope,
  seq: Schema.Number,
  id: Schema.String,
  kind: Schema.String,
  body: Schema.Json,
});
export const DeskError = Schema.Struct({ code: Schema.String, message: Schema.String });

export type DeskCursor = typeof DeskCursor.Type;
export type DeskCommand = typeof DeskCommand.Type;
export type DeskReceipt = typeof DeskReceipt.Type;
export type DeskEvent = typeof DeskEvent.Type;
export type DeskError = typeof DeskError.Type;

/** One write claim a task declares: a path and whether the task writes it. */
export const DeskFileClaim = Schema.Struct({ path: Schema.String, write: Schema.Boolean });
export type DeskFileClaim = typeof DeskFileClaim.Type;

/** One task of a client-edited manual breakdown submitted with a post. */
export const DeskTaskDraft = Schema.Struct({
  id: Schema.String,
  title: Schema.String,
  member: Schema.String,
  deps: Schema.Array(Schema.String),
  reviewer: Schema.NullOr(Schema.String),
  files: Schema.Array(DeskFileClaim),
});
export type DeskTaskDraft = typeof DeskTaskDraft.Type;

/** One B9 task as the room snapshot projects it for the timeline, board and stop controls. */
export const DeskTaskState = Schema.Literals([
  "queued",
  "claimed",
  "running",
  "stopping",
  "review",
  "accepted",
  "failed",
  "blocked",
]);
export type DeskTaskState = typeof DeskTaskState.Type;

/**
 * One pending approval the server computed for a queued/blocked task whose next claim
 * evaluates to "ask" under the current policy. The client approves with exactly these
 * fields; it never fabricates a digest, plan version or expiry.
 */
export const DeskTaskApproval = Schema.Struct({
  actionDigest: Schema.String,
  planVersion: Schema.Int,
  /** Server-derived expiry (now + approval TTL); approving after expiry is rejected. */
  expiresAt: Schema.Number,
});
export type DeskTaskApproval = typeof DeskTaskApproval.Type;

export const DeskTaskSnapshot = Schema.Struct({
  id: Schema.String,
  title: Schema.String,
  member: Schema.String,
  deps: Schema.Array(Schema.String),
  reviewer: Schema.NullOr(Schema.String),
  files: Schema.Array(DeskFileClaim),
  state: DeskTaskState,
  attempt: Schema.Int,
  revision: Schema.Int,
  artifact: Schema.NullOr(Schema.String),
  error: Schema.NullOr(Schema.String),
  /** Present only when the task genuinely awaits approval (absent/null otherwise). */
  approval: Schema.optional(Schema.NullOr(DeskTaskApproval)),
});
export type DeskTaskSnapshot = typeof DeskTaskSnapshot.Type;

/** The workspace policy scope as the UI displays it; defaults to C / level 1 when unset. */
export const DeskPolicySnapshot = Schema.Struct({
  mode: Schema.Literals(["B", "C"]),
  level: Schema.Int,
});
export type DeskPolicySnapshot = typeof DeskPolicySnapshot.Type;

/**
 * One parked request preserved across restarts; the id is the idempotent requestId and the
 * room is where the delivery command must address it.
 */
export const DeskPendingSnapshot = Schema.Struct({
  id: Schema.String,
  prompt: Schema.String,
  room: Schema.String,
});
export type DeskPendingSnapshot = typeof DeskPendingSnapshot.Type;

/**
 * C14 setup rehydration: the authenticated workspace's current mode, roster, revision,
 * the still-pending request, the room's pause marker, the policy scope, and the room's
 * task snapshot. The room selects which pause marker and task list to read.
 */
export const DeskSetupQuery = Schema.Struct({
  projectId: Schema.String,
  room: Schema.String,
});
export type DeskSetupQuery = typeof DeskSetupQuery.Type;

export const DeskSetupSnapshot = Schema.Struct({
  projectId: Schema.String,
  room: Schema.String,
  revision: Schema.Number,
  mode: Schema.Literals(["new", "solo", "team"]),
  roster: Schema.NullOr(DeskRoster),
  pending: Schema.NullOr(DeskPendingSnapshot),
  /**
   * In team mode: the confirmed parked request whose delivery command never ran (a crash
   * between choose(confirm) and delivery). The client re-delivers it with the idempotent
   * derived requestId; rows whose `deliver:<id>` command already executed are excluded.
   */
  readyToDeliver: Schema.NullOr(DeskPendingSnapshot),
  paused: Schema.Boolean,
  policy: DeskPolicySnapshot,
  tasks: Schema.Array(DeskTaskSnapshot),
});
export type DeskSetupSnapshot = typeof DeskSetupSnapshot.Type;

/** One previous turn in the local-advisor team-design discussion. */
export const DeskAdvisorTurn = Schema.Struct({
  role: Schema.Literals(["user", "advisor"]),
  text: Schema.String,
});
export type DeskAdvisorTurn = typeof DeskAdvisorTurn.Type;

/**
 * Read-only team-design discussion: the user talks with one explicitly chosen local
 * advisor about the pending goal and the local candidates. The advisor only proposes a
 * roster draft; it never receives the original task's execution authority.
 */
export const DeskDiscussInput = Schema.Struct({
  projectId: Schema.String,
  room: Schema.String,
  requestId: Schema.String,
  advisor: ModelSelection,
  goal: Schema.String,
  message: Schema.String,
  history: Schema.Array(DeskAdvisorTurn),
  draft: Schema.NullOr(DeskRoster),
});
export type DeskDiscussInput = typeof DeskDiscussInput.Type;

export const DeskDiscussResult = Schema.Struct({
  reply: Schema.String,
  roster: Schema.NullOr(DeskRoster),
});
export type DeskDiscussResult = typeof DeskDiscussResult.Type;

/** draft: targets, candidate instance ids, the draft, and a discussion flag.
 *  A discussion session never receives the original task's execution authority. */
export const DeskDraftBody = Schema.Struct({
  targets: Schema.Array(Schema.String),
  candidates: Schema.Array(Schema.String),
  draft: Schema.String,
  discuss: Schema.Boolean,
});
export type DeskDraftBody = typeof DeskDraftBody.Type;

/** choose: confirm (roster required), skip, or cancel. */
export const DeskChooseBody = Schema.Struct({
  choice: Schema.Literals(["confirm", "skip", "cancel"]),
  roster: Schema.optional(DeskRoster),
});
export type DeskChooseBody = typeof DeskChooseBody.Type;

/** post: the text, structured recipients, auto-routing, an optional reply link, and
 *  an optional model selection; without one the server falls back to the first ready
 *  local candidate's first model. An optional client-edited task breakdown turns the
 *  post into a graph dispatch (validated against the same-room roster). */
export const DeskPostBody = Schema.Struct({
  text: Schema.String,
  to: Schema.Array(Schema.String),
  auto: Schema.Boolean,
  replyTo: Schema.optional(Schema.String),
  modelSelection: Schema.optional(ModelSelection),
  tasks: Schema.optional(Schema.Array(DeskTaskDraft)),
  /**
   * Parked-request delivery/recovery anchor: the id of the same-workspace, same-room
   * `yc_request` row in state team-ready whose team delivery this post runs. The delivery
   * identity derives from it (`post:deliver:<deliveryFrom>`), so a retry with a fresh
   * requestId still dedupes through the reserve/claim machinery and sends at most once.
   */
  deliveryFrom: Schema.optional(Schema.String),
});
export type DeskPostBody = typeof DeskPostBody.Type;

/** assign: the task, the new same-room member, the proposed graph and claims, and the reviewer. */
export const DeskAssignBody = Schema.Struct({
  taskId: Schema.String,
  memberId: Schema.String,
  deps: Schema.Array(Schema.String),
  files: Schema.Array(DeskFileClaim),
  reviewer: Schema.NullOr(Schema.String),
});
export type DeskAssignBody = typeof DeskAssignBody.Type;

/** approve: binds one task action until it expires; only the authenticated user may approve. */
export const DeskApproveBody = Schema.Struct({
  taskId: Schema.String,
  attempt: Schema.Int,
  actionDigest: Schema.String,
  planVersion: Schema.Int,
  expiresAt: Schema.Number,
});
export type DeskApproveBody = typeof DeskApproveBody.Type;

export const DeskPolicyRestrictions = Schema.Struct({
  runtimeMode: Schema.NullOr(Schema.String),
  tools: Schema.Array(Schema.String),
  resourceBounds: Schema.NullOr(Schema.String),
});
export type DeskPolicyRestrictions = typeof DeskPolicyRestrictions.Type;

/** policy: the authorization mode (B or C), the member/task level, and enforcement bounds. */
export const DeskPolicyBody = Schema.Struct({
  mode: Schema.Literals(["B", "C"]),
  level: Schema.optional(Schema.Int),
  restrictions: Schema.optional(DeskPolicyRestrictions),
  deadline: Schema.optional(Schema.NullOr(Schema.Number)),
  completionCondition: Schema.optional(Schema.NullOr(Schema.String)),
});
export type DeskPolicyBody = typeof DeskPolicyBody.Type;

/** stop: without a taskId the whole room pauses; with one, only that task's run stops. */
export const DeskStopBody = Schema.Struct({
  taskId: Schema.optional(Schema.String),
  attempt: Schema.optional(Schema.Int),
});
export type DeskStopBody = typeof DeskStopBody.Type;

/** resume: reauthorizes the queued tasks and reopens the room's claims. */
export const DeskResumeBody = Schema.Struct({});
export type DeskResumeBody = typeof DeskResumeBody.Type;

/** review: the reviewer's decision. The actor is the authenticated user, never a body field. */
export const DeskReviewBody = Schema.Struct({
  taskId: Schema.String,
  attempt: Schema.Int,
  accepted: Schema.Boolean,
  opinion: Schema.String,
});
export type DeskReviewBody = typeof DeskReviewBody.Type;

/**
 * Decodes a command body with the schema of its action. A command body is never
 * executed as raw JSON; every action re-decodes its body through this gate, and
 * fields the action does not declare (such as a smuggled actor identity) are
 * dropped by decoding.
 */
export function decodeDeskActionBody(
  action: "draft",
  body: unknown,
): ReturnType<typeof deskDecodeDraft>;
export function decodeDeskActionBody(
  action: "choose",
  body: unknown,
): ReturnType<typeof deskDecodeChoose>;
export function decodeDeskActionBody(
  action: "post",
  body: unknown,
): ReturnType<typeof deskDecodePost>;
export function decodeDeskActionBody(
  action: "assign",
  body: unknown,
): ReturnType<typeof deskDecodeAssign>;
export function decodeDeskActionBody(
  action: "approve",
  body: unknown,
): ReturnType<typeof deskDecodeApprove>;
export function decodeDeskActionBody(
  action: "policy",
  body: unknown,
): ReturnType<typeof deskDecodePolicy>;
export function decodeDeskActionBody(
  action: "stop",
  body: unknown,
): ReturnType<typeof deskDecodeStop>;
export function decodeDeskActionBody(
  action: "resume",
  body: unknown,
): ReturnType<typeof deskDecodeResume>;
export function decodeDeskActionBody(
  action: "review",
  body: unknown,
): ReturnType<typeof deskDecodeReview>;
export function decodeDeskActionBody(
  action: DeskAction,
  body: unknown,
): ReturnType<
  | typeof deskDecodeDraft
  | typeof deskDecodeChoose
  | typeof deskDecodePost
  | typeof deskDecodeAssign
  | typeof deskDecodeApprove
  | typeof deskDecodePolicy
  | typeof deskDecodeStop
  | typeof deskDecodeResume
  | typeof deskDecodeReview
>;
export function decodeDeskActionBody(action: DeskAction, body: unknown) {
  switch (action) {
    case "draft":
      return deskDecodeDraft(body);
    case "choose":
      return deskDecodeChoose(body);
    case "post":
      return deskDecodePost(body);
    case "assign":
      return deskDecodeAssign(body);
    case "approve":
      return deskDecodeApprove(body);
    case "policy":
      return deskDecodePolicy(body);
    case "stop":
      return deskDecodeStop(body);
    case "resume":
      return deskDecodeResume(body);
    case "review":
      return deskDecodeReview(body);
  }
}

const deskDecodeDraft = Schema.decodeUnknownEffect(DeskDraftBody);
const deskDecodeChoose = Schema.decodeUnknownEffect(DeskChooseBody);
const deskDecodePost = Schema.decodeUnknownEffect(DeskPostBody);
const deskDecodeAssign = Schema.decodeUnknownEffect(DeskAssignBody);
const deskDecodeApprove = Schema.decodeUnknownEffect(DeskApproveBody);
const deskDecodePolicy = Schema.decodeUnknownEffect(DeskPolicyBody);
const deskDecodeStop = Schema.decodeUnknownEffect(DeskStopBody);
const deskDecodeResume = Schema.decodeUnknownEffect(DeskResumeBody);
const deskDecodeReview = Schema.decodeUnknownEffect(DeskReviewBody);
