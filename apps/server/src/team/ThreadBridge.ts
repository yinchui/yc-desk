import {
  DEFAULT_PROVIDER_INTERACTION_MODE,
  DEFAULT_RUNTIME_MODE,
  type ModelSelection,
  type OrchestrationV2Actor,
  type OrchestrationV2CreationSource,
  ProjectId,
  RunId,
  ThreadId,
  type ThreadToolOverrides,
} from "@t3tools/contracts";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Schema from "effect/Schema";
import type { OrchestratorV2Error } from "../orchestration-v2/Orchestrator.ts";
import {
  ThreadManagementError,
  ThreadManagementService,
  type ThreadManagementSendInput,
} from "../orchestration-v2/ThreadManagementService.ts";
import {
  createThreadCommandId,
  memberThreadId,
  routerCreateCommandId,
  routerThreadId,
  sendCommandId,
} from "./Delivery.ts";
import * as TeamStore from "./TeamStore.ts";

/** The queue entry point: a delivery always joins the member's queue, never steers a running turn. */
export const sendQueued = (
  tm: ThreadManagementService["Service"],
  input: ThreadManagementSendInput,
) => tm.sendToThread({ ...input, mode: "queue" });

/** A worktree-based thread is built from the committed ref only; nothing dirty is copied. */
const WORKTREE_COMMITTED_NOTICE =
  "Uncommitted changes are not copied: the thread worktree uses the committed version only.";

const memberThreadTitle = (member: string): string => `YC Desk ${member}`;
const routerThreadTitle = (room: string): string => `YC Desk router ${room}`;

export type DeliverRequest = {
  readonly workspace: string;
  readonly room: string;
  /** The posted message id; every recipient gets its own per-recipient message id. */
  readonly message: string;
  readonly text: string;
  /** The recipient member id; never a display name. */
  readonly member: string;
  readonly attempt: number;
  readonly projectId: ProjectId;
  readonly modelSelection: ModelSelection;
  readonly branch: string | null;
  readonly worktreePath: string | null;
  readonly toolOverrides?: ThreadToolOverrides;
  readonly createdBy: OrchestrationV2Actor;
  readonly creationSource: OrchestrationV2CreationSource;
};

export type DeliverStatus = "sent" | "replayed" | "uncertain" | "blocked";

export type DeliverResult = {
  readonly status: DeliverStatus;
  readonly threadId: ThreadId;
  readonly commandId: ReturnType<typeof sendCommandId>;
  readonly runId: RunId | null;
  /** Set when a worktree-based thread was used, so the caller can tell the user. */
  readonly notice?: string;
};

export type RouterThreadInput = {
  readonly workspace: string;
  readonly room: string;
  readonly projectId: ProjectId;
  readonly modelSelection: ModelSelection;
  readonly branch: string | null;
  readonly worktreePath: string | null;
  readonly toolOverrides?: ThreadToolOverrides;
  readonly createdBy: OrchestrationV2Actor;
  readonly creationSource: OrchestrationV2CreationSource;
};

export type RouterThreadResult = {
  readonly threadId: ThreadId;
  readonly commandId: ReturnType<typeof routerCreateCommandId>;
};

export class ThreadBridgeOwnershipError extends Schema.TaggedError<ThreadBridgeOwnershipError>()(
  "ThreadBridgeOwnershipError",
  { threadId: ThreadId, projectId: ProjectId },
) {
  override get message(): string {
    return `Thread ${this.threadId} does not belong to project ${this.projectId}; delivery refused.`;
  }
}

export type ThreadBridgeError =
  | TeamStore.TeamStoreError
  | ThreadBridgeOwnershipError
  | ThreadManagementError
  | OrchestratorV2Error;

export class ThreadBridge extends Context.Service<
  ThreadBridge,
  {
    readonly deliver: (request: DeliverRequest) => Effect.Effect<DeliverResult, ThreadBridgeError>;
    readonly ensureRouterThread: (
      input: RouterThreadInput,
    ) => Effect.Effect<RouterThreadResult, ThreadBridgeError>;
  }
>()("t3/team/ThreadBridge") {}

const make = Effect.gen(function* () {
  const store = yield* TeamStore.TeamStore;
  const tm = yield* ThreadManagementService;

  const createMemberThread = Effect.fnUntraced(function* (
    request: DeliverRequest,
    threadId: ThreadId,
    commandId: ReturnType<typeof createThreadCommandId>,
  ) {
    yield* tm.dispatch({
      type: "thread.create",
      createdBy: request.createdBy,
      creationSource: request.creationSource,
      commandId,
      threadId,
      projectId: request.projectId,
      title: memberThreadTitle(request.member),
      modelSelection: request.modelSelection,
      runtimeMode: DEFAULT_RUNTIME_MODE,
      interactionMode: DEFAULT_PROVIDER_INTERACTION_MODE,
      branch: request.branch,
      worktreePath: request.worktreePath,
      ...(request.toolOverrides === undefined ? {} : { toolOverrides: request.toolOverrides }),
    });
  });

  /** Four-way ownership (environment/project/member/thread) before any send. */
  const verifyOwnership = Effect.fnUntraced(function* (
    request: DeliverRequest,
    threadId: ThreadId,
  ) {
    const records = yield* tm.getThreadRecords(threadId, []).pipe(Effect.orElseSucceed(() => null));
    if (records === null) {
      return yield* new ThreadBridgeOwnershipError({
        threadId,
        projectId: request.projectId,
      });
    }
    const thread = records.thread;
    if (thread.projectId !== request.projectId || thread.deletedAt !== null) {
      return yield* new ThreadBridgeOwnershipError({
        threadId,
        projectId: request.projectId,
      });
    }
    // The member's thread is derived from the member, and the binding was written server-side;
    // a divergence here means a replay raced a replacement, so fail closed.
    if (threadId !== memberThreadId(request.workspace, request.room, request.member)) {
      return yield* new ThreadBridgeOwnershipError({
        threadId,
        projectId: request.projectId,
      });
    }
  });

  const deliver = Effect.fn("ThreadBridge.deliver")(function* (request: DeliverRequest) {
    const scope: TeamStore.TeamScope = { workspace: request.workspace, room: request.room };
    const key: TeamStore.Attempt = {
      workspace: request.workspace,
      room: request.room,
      message: request.message,
      member: request.member,
      attempt: request.attempt,
      revision: 0,
    };
    const threadId = memberThreadId(request.workspace, request.room, request.member);
    const createCmd = createThreadCommandId(request.workspace, request.room, request.member);
    const sendCmd = sendCommandId(
      request.workspace,
      request.room,
      request.message,
      request.member,
      request.attempt,
    );

    // 1. Reserve the thread, the send command and the public event in one transaction, before I/O.
    yield* store.reserve({
      scope,
      message: request.message,
      text: request.text,
      member: request.member,
      attempt: request.attempt,
      thread: threadId,
      command: sendCmd,
      projectId: request.projectId,
      modelSelection: request.modelSelection,
      createdBy: request.createdBy,
      creationSource: request.creationSource,
    });

    // 2. A dispatched send already owns its receipt; replay it, never start a second run.
    if (yield* tm.hasReceipt(sendCmd)) {
      const delivery = yield* store.deliveryState(key);
      if (delivery?.state === "sent" && delivery.run !== null) {
        return {
          status: "replayed",
          threadId,
          commandId: sendCmd,
          runId: RunId.make(delivery.run),
        } satisfies DeliverResult;
      }
      // The send dispatched but its run id was lost: blocked, no blind retry.
      yield* store.record(key, null, "uncertain");
      return {
        status: "uncertain",
        threadId,
        commandId: sendCmd,
        runId: null,
      } satisfies DeliverResult;
    }

    // 3. Claim once; losing the claim means another worker owns this delivery.
    const ticket = yield* store.claim(key);
    if (ticket === null) {
      return {
        status: "blocked",
        threadId,
        commandId: sendCmd,
        runId: null,
      } satisfies DeliverResult;
    }

    // 4. Create the empty member thread (idempotent via the create receipt), then verify ownership.
    if (!(yield* tm.hasReceipt(createCmd))) {
      const existing = yield* tm
        .getThreadRecords(threadId, [])
        .pipe(Effect.orElseSucceed(() => null));
      if (existing === null) {
        yield* createMemberThread(request, threadId, createCmd);
      }
    }
    yield* verifyOwnership(request, threadId);

    // 5. Send only after the durable reservation and ownership checks committed.
    const sent = yield* sendQueued(tm, ticket.input);

    // 6. Record the run id so a replay answers for the original run.
    yield* store.record(key, sent.run.id, "sent");
    return {
      status: "sent",
      threadId,
      commandId: sendCmd,
      runId: sent.run.id,
      ...(request.worktreePath === null ? {} : { notice: WORKTREE_COMMITTED_NOTICE }),
    } satisfies DeliverResult;
  });

  const ensureRouterThread = Effect.fn("ThreadBridge.ensureRouterThread")(function* (
    input: RouterThreadInput,
  ) {
    const threadId = routerThreadId(input.workspace, input.room);
    const commandId = routerCreateCommandId(input.workspace, input.room);
    if (!(yield* tm.hasReceipt(commandId))) {
      const existing = yield* tm
        .getThreadRecords(threadId, [])
        .pipe(Effect.orElseSucceed(() => null));
      if (existing === null) {
        // The dedicated read-only router thread: plan + approval-required, with the team's tool
        // policy. T3 has no per-send no-tools switch, so this verified mode is the read-only
        // contract B5 relies on (see the B5/B8 residual note).
        yield* tm.dispatch({
          type: "thread.create",
          createdBy: input.createdBy,
          creationSource: input.creationSource,
          commandId,
          threadId,
          projectId: input.projectId,
          title: routerThreadTitle(input.room),
          modelSelection: input.modelSelection,
          runtimeMode: "approval-required",
          interactionMode: "plan",
          branch: input.branch,
          worktreePath: input.worktreePath,
          ...(input.toolOverrides === undefined ? {} : { toolOverrides: input.toolOverrides }),
        });
      }
    }
    // Verify the existing or freshly created router thread satisfies B5's read-only contract.
    const records = yield* tm.getThreadRecords(threadId, []).pipe(Effect.orElseSucceed(() => null));
    if (
      records === null ||
      records.thread.projectId !== input.projectId ||
      records.thread.interactionMode !== "plan" ||
      records.thread.runtimeMode !== "approval-required"
    ) {
      return yield* new ThreadBridgeOwnershipError({
        threadId,
        projectId: input.projectId,
      });
    }
    return { threadId, commandId } satisfies RouterThreadResult;
  });

  return ThreadBridge.of({ deliver, ensureRouterThread });
});

export const layer = Layer.effect(ThreadBridge, make);
