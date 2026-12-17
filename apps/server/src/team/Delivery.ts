import {
  CommandId,
  EnvironmentId,
  MessageId,
  ModelSelection,
  OrchestrationV2Actor,
  OrchestrationV2CreationSource,
  ProjectId,
  ThreadId,
  ThreadToolOverrides,
} from "@t3tools/contracts";
import * as Equal from "effect/Equal";
import * as Schema from "effect/Schema";

import type { ThreadManagementSendInput } from "../orchestration-v2/ThreadManagementService.ts";

/** Per-workspace deduplication key: the same message to the same member at the same attempt. */
export const deliveryKey = (room: string, message: string, member: string, attempt: number) =>
  JSON.stringify([room, message, member, attempt]);

/** Lifecycle of one reserved delivery row in `yc_delivery.state`. */
export type DeliveryState = "pending" | "claimed" | "sent" | "uncertain";

/**
 * The workspace key is the local environment id combined with the project id (plan-shared
 * contract). C12 must pass the authenticated environment/project and derive the workspace from
 * this, never from a client-supplied shadow value.
 */
export const workspaceKey = (environmentId: EnvironmentId, projectId: ProjectId): string =>
  `${environmentId}:${projectId}`;

/** A server-generated identifier lives in its own namespace so replays read identical values. */
const stablePart = (value: string): string => encodeURIComponent(value);

/** The member's dedicated thread; keyed by workspace+room+member, so rooms never share threads. */
export const memberThreadId = (workspace: string, room: string, member: string): ThreadId =>
  ThreadId.make(
    ["thread", "desk", stablePart(workspace), stablePart(room), stablePart(member)].join(":"),
  );

/** The `thread.create` command id, reserved in the create namespace. */
export const createThreadCommandId = (workspace: string, room: string, member: string): CommandId =>
  CommandId.make(
    [
      "command",
      "desk",
      "create-thread",
      stablePart(workspace),
      stablePart(room),
      stablePart(member),
    ].join(":"),
  );

/** The dedicated read-only router thread, one per workspace+room; B8 owns creating it. */
export const routerThreadId = (workspace: string, room: string): ThreadId =>
  ThreadId.make(["thread", "desk", "router", stablePart(workspace), stablePart(room)].join(":"));

/** The router thread's `thread.create` command id, reserved in the create namespace. */
export const routerCreateCommandId = (workspace: string, room: string): CommandId =>
  CommandId.make(
    ["command", "desk", "create-router", stablePart(workspace), stablePart(room)].join(":"),
  );

/**
 * The dedicated read-only advisor thread, one per workspace+room+advisor instance+model.
 * Advisor discussions only propose roster drafts; they are independent from router and
 * member threads and never receive the original task's execution authority.
 */
export const advisorThreadId = (
  workspace: string,
  room: string,
  instance: string,
  model: string,
): ThreadId =>
  ThreadId.make(
    [
      "thread",
      "desk",
      "advisor",
      stablePart(workspace),
      stablePart(room),
      stablePart(instance),
      stablePart(model),
    ].join(":"),
  );

/** The advisor thread's `thread.create` command id, reserved in the create namespace. */
export const advisorCreateCommandId = (
  workspace: string,
  room: string,
  instance: string,
  model: string,
): CommandId =>
  CommandId.make(
    [
      "command",
      "desk",
      "create-advisor",
      stablePart(workspace),
      stablePart(room),
      stablePart(instance),
      stablePart(model),
    ].join(":"),
  );

/** The `message.dispatch` command id, reserved in the send namespace. */
export const sendCommandId = (
  workspace: string,
  room: string,
  message: string,
  member: string,
  attempt: number,
): CommandId =>
  CommandId.make(
    [
      "command",
      "desk",
      "send",
      stablePart(workspace),
      stablePart(room),
      stablePart(message),
      stablePart(member),
      String(attempt),
    ].join(":"),
  );

/** Unique per recipient: the same message sent to two members gets two message ids. */
export const sendMessageId = (
  workspace: string,
  room: string,
  message: string,
  member: string,
  attempt: number,
): MessageId =>
  MessageId.make(
    [
      "message",
      "desk",
      "send",
      stablePart(workspace),
      stablePart(room),
      stablePart(message),
      stablePart(member),
      String(attempt),
    ].join(":"),
  );

/**
 * The public `yc_event` body for one posted message, shared by every recipient delivery. It
 * carries the send context plus thread creation metadata (branch/worktree/tool overrides) so an
 * isolated thread can be rebuilt on recovery. Tokens and private tool logs never reach it. The
 * three metadata fields are optional so legacy rows decode to `undefined`, distinct from `null`.
 */
export const DeliveryEventBody = Schema.Struct({
  type: Schema.Literal("delivery"),
  message: Schema.String,
  text: Schema.String,
  projectId: ProjectId,
  modelSelection: ModelSelection,
  createdBy: OrchestrationV2Actor,
  creationSource: OrchestrationV2CreationSource,
  branch: Schema.optional(Schema.NullOr(Schema.String)),
  worktreePath: Schema.optional(Schema.NullOr(Schema.String)),
  toolOverrides: Schema.optional(ThreadToolOverrides),
});
export type DeliveryEventBody = typeof DeliveryEventBody.Type;

const encodeDeliveryEventCodec = Schema.encodeSync(DeliveryEventBody);
const decodeDeliveryEventCodec = Schema.decodeUnknownSync(DeliveryEventBody);

export const encodeDeliveryEvent = (body: DeliveryEventBody): string =>
  JSON.stringify(encodeDeliveryEventCodec(body));

export const decodeDeliveryEvent = (raw: string): DeliveryEventBody | null => {
  try {
    return decodeDeliveryEventCodec(JSON.parse(raw));
  } catch {
    return null;
  }
};

/**
 * Semantic equality for delivery events: legacy rows written before the branch/worktree/tool
 * metadata fields decode `branch`/`worktreePath` as `undefined`, which is equivalent to the
 * explicit `null` a fresh reservation writes. A genuine body difference still returns false.
 */
export const deliveryEventsEquivalent = (a: DeliveryEventBody, b: DeliveryEventBody): boolean =>
  a.type === b.type &&
  a.message === b.message &&
  a.text === b.text &&
  a.projectId === b.projectId &&
  a.createdBy === b.createdBy &&
  a.creationSource === b.creationSource &&
  (a.branch ?? null) === (b.branch ?? null) &&
  (a.worktreePath ?? null) === (b.worktreePath ?? null) &&
  Equal.equals(a.modelSelection, b.modelSelection) &&
  Equal.equals(a.toolOverrides, b.toolOverrides);

export type DeliverySendContext = Pick<
  DeliveryEventBody,
  "text" | "projectId" | "modelSelection" | "createdBy" | "creationSource"
>;

/** Builds the server-side send input; `commandId` and `threadId` come from stored reservations. */
export const buildSendInput = (input: {
  readonly workspace: string;
  readonly room: string;
  readonly message: string;
  readonly member: string;
  readonly attempt: number;
  readonly threadId: ThreadId;
  readonly commandId: CommandId;
  readonly context: DeliverySendContext;
}): ThreadManagementSendInput => ({
  projectId: input.context.projectId,
  commandId: input.commandId,
  threadId: input.threadId,
  messageId: sendMessageId(input.workspace, input.room, input.message, input.member, input.attempt),
  text: input.context.text,
  attachments: [],
  modelSelection: input.context.modelSelection,
  mode: "queue",
  createdBy: input.context.createdBy,
  creationSource: input.context.creationSource,
});
