import {
  CommandId,
  DEFAULT_PROVIDER_INTERACTION_MODE,
  DEFAULT_RUNTIME_MODE,
  EnvironmentId,
  type MessageId,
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
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";
import { ServerEnvironmentIdentity } from "../environment/ServerEnvironment.ts";
import type { OrchestratorV2Error } from "../orchestration-v2/Orchestrator.ts";
import { ProjectStoreV2, ProjectStoreV2Error } from "../orchestration-v2/ProjectStore.ts";
import {
  ThreadManagementError,
  ThreadManagementService,
  type ThreadManagementInterruptInput,
  type ThreadManagementInterruptResult,
  type ThreadManagementSendInput,
} from "../orchestration-v2/ThreadManagementService.ts";
import {
  advisorCreateCommandId,
  advisorThreadId,
  createThreadCommandId,
  memberThreadId,
  routerCreateCommandId,
  routerThreadId,
  sendCommandId,
  sendMessageId,
  workspaceKey,
} from "./Delivery.ts";
import * as TeamStore from "./TeamStore.ts";

/** The queue entry point: a delivery always joins the member's queue, never steers a running turn. */
const sendQueued = (tm: ThreadManagementService["Service"], input: ThreadManagementSendInput) =>
  tm.sendToThread({ ...input, mode: "queue" });

/** The interrupt command id, namespaced per task attempt so a duplicate stop replays the same id. */
export const interruptCommandId = (
  workspace: string,
  room: string,
  taskId: string,
  member: string,
  attempt: number,
): CommandId =>
  CommandId.make(
    [
      "command",
      "desk",
      "interrupt",
      encodeURIComponent(workspace),
      encodeURIComponent(room),
      encodeURIComponent(taskId),
      encodeURIComponent(member),
      String(attempt),
    ].join(":"),
  );

/** A worktree-based thread is built from the committed ref only; nothing dirty is copied. */
const WORKTREE_COMMITTED_NOTICE =
  "Uncommitted changes are not copied: the thread worktree uses the committed version only.";

const memberThreadTitle = (member: string): string => `YC Desk ${member}`;
const routerThreadTitle = (room: string): string => `YC Desk router ${room}`;
const advisorThreadTitle = (room: string): string => `YC Desk advisor ${room}`;

export type DeliverRequest = {
  readonly environmentId: EnvironmentId;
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
  readonly environmentId: EnvironmentId;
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

export type InterruptRequest = {
  readonly environmentId: EnvironmentId;
  readonly projectId: ProjectId;
  readonly scope: TeamStore.TeamScope;
  readonly member: string;
  readonly commandId: CommandId;
  readonly runId: RunId | null;
};

/** Receipt + current status probe for one delivery, feeding `Recovery.reconcile`. */
export type DeliveryProbe = {
  readonly receipt: boolean;
  readonly status: string;
};

export class ThreadBridgeOwnershipError extends Schema.TaggedError<ThreadBridgeOwnershipError>()(
  "ThreadBridgeOwnershipError",
  {
    projectId: ProjectId,
    reason: Schema.Literals([
      "workspace-mismatch",
      "environment-mismatch",
      "project-missing",
      "thread-missing",
      "thread-project-mismatch",
      "thread-deleted",
      "thread-binding-mismatch",
      "router-mode-mismatch",
      "advisor-mode-mismatch",
    ]),
    environmentId: Schema.optional(EnvironmentId),
    threadId: Schema.optional(ThreadId),
  },
) {
  override get message(): string {
    return `Delivery ownership check failed for project ${this.projectId}: ${this.reason}.`;
  }
}

export type ThreadBridgeError =
  | TeamStore.TeamStoreError
  | ThreadBridgeOwnershipError
  | ProjectStoreV2Error
  | ThreadManagementError
  | OrchestratorV2Error;

export class ThreadBridge extends Context.Service<
  ThreadBridge,
  {
    readonly deliver: (request: DeliverRequest) => Effect.Effect<DeliverResult, ThreadBridgeError>;
    readonly ensureRouterThread: (
      input: RouterThreadInput,
    ) => Effect.Effect<RouterThreadResult, ThreadBridgeError>;
    /** Creates or verifies the independent read-only team-design advisor thread. */
    readonly ensureAdvisorThread: (
      input: RouterThreadInput,
    ) => Effect.Effect<RouterThreadResult, ThreadBridgeError>;
    /** Stops a member's task run with the recorded ids, after verifying scope ownership. */
    readonly interrupt: (
      input: InterruptRequest,
    ) => Effect.Effect<ThreadManagementInterruptResult, ThreadBridgeError>;
    /** Reads the receipt and current run status so recovery never guesses about side effects. */
    readonly probeDelivery: (input: {
      readonly threadId: ThreadId;
      readonly commandId: CommandId;
      readonly runId: string | null;
    }) => Effect.Effect<DeliveryProbe, ThreadBridgeError>;
  }
>()("t3/team/ThreadBridge") {}

const make = Effect.gen(function* () {
  const store = yield* TeamStore.TeamStore;
  const tm = yield* ThreadManagementService;
  const identity = yield* ServerEnvironmentIdentity;
  const projects = yield* ProjectStoreV2;

  /** Environment/project/workspace ownership, checked before any reservation or I/O. */
  const verifyScope = Effect.fnUntraced(function* (input: {
    readonly workspace: string;
    readonly environmentId: EnvironmentId;
    readonly projectId: ProjectId;
  }) {
    if (input.workspace !== workspaceKey(input.environmentId, input.projectId)) {
      return yield* new ThreadBridgeOwnershipError({
        projectId: input.projectId,
        environmentId: input.environmentId,
        reason: "workspace-mismatch",
      });
    }
    if ((yield* identity.getEnvironmentId) !== input.environmentId) {
      return yield* new ThreadBridgeOwnershipError({
        projectId: input.projectId,
        environmentId: input.environmentId,
        reason: "environment-mismatch",
      });
    }
    const project = yield* projects.get(input.projectId);
    if (Option.isNone(project) || project.value.deletedAt !== null) {
      return yield* new ThreadBridgeOwnershipError({
        projectId: input.projectId,
        environmentId: input.environmentId,
        reason: "project-missing",
      });
    }
  });

  /** Thread ownership for a member delivery: project, deletedAt and deterministic member thread. */
  const verifyMemberThread = Effect.fnUntraced(function* (input: {
    readonly workspace: string;
    readonly room: string;
    readonly member: string;
    readonly environmentId: EnvironmentId;
    readonly projectId: ProjectId;
    readonly threadId: ThreadId;
  }) {
    const records = yield* tm
      .getThreadRecords(input.threadId, [])
      .pipe(Effect.orElseSucceed(() => null));
    if (records === null) {
      return yield* new ThreadBridgeOwnershipError({
        projectId: input.projectId,
        environmentId: input.environmentId,
        threadId: input.threadId,
        reason: "thread-missing",
      });
    }
    const thread = records.thread;
    if (thread.projectId !== input.projectId) {
      return yield* new ThreadBridgeOwnershipError({
        projectId: input.projectId,
        environmentId: input.environmentId,
        threadId: input.threadId,
        reason: "thread-project-mismatch",
      });
    }
    if (thread.deletedAt !== null) {
      return yield* new ThreadBridgeOwnershipError({
        projectId: input.projectId,
        environmentId: input.environmentId,
        threadId: input.threadId,
        reason: "thread-deleted",
      });
    }
    if (input.threadId !== memberThreadId(input.workspace, input.room, input.member)) {
      return yield* new ThreadBridgeOwnershipError({
        projectId: input.projectId,
        environmentId: input.environmentId,
        threadId: input.threadId,
        reason: "thread-binding-mismatch",
      });
    }
  });

  /** Finds the run the thread records hold for this message, or undefined when not one unique run. */
  const findSentRun = Effect.fnUntraced(function* (threadId: ThreadId, messageId: MessageId) {
    const records = yield* tm
      .getThreadRecords(threadId, ["runs"], { runForMessageId: messageId })
      .pipe(Effect.orElseSucceed(() => null));
    if (records === null || records.runs.length !== 1) return undefined;
    return records.runs[0];
  });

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

  const deliver = Effect.fn("ThreadBridge.deliver")(function* (request: DeliverRequest) {
    // 0. Environment/project/workspace ownership, before reserving or any I/O.
    yield* verifyScope({
      workspace: request.workspace,
      environmentId: request.environmentId,
      projectId: request.projectId,
    });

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
    const messageId = sendMessageId(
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
      branch: request.branch,
      worktreePath: request.worktreePath,
      ...(request.toolOverrides === undefined ? {} : { toolOverrides: request.toolOverrides }),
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
      // The recorded run id was lost: recover it from the thread records when unambiguous.
      const run = yield* findSentRun(threadId, messageId);
      if (run !== undefined) {
        yield* store.record(key, run.id, "sent");
        return {
          status: "replayed",
          threadId,
          commandId: sendCmd,
          runId: run.id,
        } satisfies DeliverResult;
      }
      // No unique run on the thread: blocked, never retried blindly.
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
    yield* verifyMemberThread({
      workspace: request.workspace,
      room: request.room,
      member: request.member,
      environmentId: request.environmentId,
      projectId: request.projectId,
      threadId,
    });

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
    yield* verifyScope({
      workspace: input.workspace,
      environmentId: input.environmentId,
      projectId: input.projectId,
    });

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
      records.thread.deletedAt !== null ||
      records.thread.interactionMode !== "plan" ||
      records.thread.runtimeMode !== "approval-required"
    ) {
      return yield* new ThreadBridgeOwnershipError({
        projectId: input.projectId,
        environmentId: input.environmentId,
        threadId,
        reason: "router-mode-mismatch",
      });
    }
    return { threadId, commandId } satisfies RouterThreadResult;
  });

  const ensureAdvisorThread = Effect.fn("ThreadBridge.ensureAdvisorThread")(function* (
    input: RouterThreadInput,
  ) {
    yield* verifyScope({
      workspace: input.workspace,
      environmentId: input.environmentId,
      projectId: input.projectId,
    });

    const threadId = advisorThreadId(
      input.workspace,
      input.room,
      input.modelSelection.instanceId,
      input.modelSelection.model,
    );
    const commandId = advisorCreateCommandId(
      input.workspace,
      input.room,
      input.modelSelection.instanceId,
      input.modelSelection.model,
    );
    if (!(yield* tm.hasReceipt(commandId))) {
      const existing = yield* tm
        .getThreadRecords(threadId, [])
        .pipe(Effect.orElseSucceed(() => null));
      if (existing === null) {
        // Independent read-only advisor thread: plan + approval-required, no worktree or
        // branch, never the original task's execution authority. T3 has no per-send no-tools
        // switch, so this verified mode is the read-only contract (same as the router thread).
        yield* tm.dispatch({
          type: "thread.create",
          createdBy: input.createdBy,
          creationSource: input.creationSource,
          commandId,
          threadId,
          projectId: input.projectId,
          title: advisorThreadTitle(input.room),
          modelSelection: input.modelSelection,
          runtimeMode: "approval-required",
          interactionMode: "plan",
          branch: null,
          worktreePath: null,
        });
      }
    }
    const records = yield* tm.getThreadRecords(threadId, []).pipe(Effect.orElseSucceed(() => null));
    if (
      records === null ||
      records.thread.projectId !== input.projectId ||
      records.thread.deletedAt !== null ||
      records.thread.interactionMode !== "plan" ||
      records.thread.runtimeMode !== "approval-required"
    ) {
      return yield* new ThreadBridgeOwnershipError({
        projectId: input.projectId,
        environmentId: input.environmentId,
        threadId,
        reason: "advisor-mode-mismatch",
      });
    }
    return { threadId, commandId } satisfies RouterThreadResult;
  });

  const interrupt = Effect.fn("ThreadBridge.interrupt")(function* (input: InterruptRequest) {
    yield* verifyScope({
      workspace: input.scope.workspace,
      environmentId: input.environmentId,
      projectId: input.projectId,
    });
    const threadId = memberThreadId(input.scope.workspace, input.scope.room, input.member);
    const interruptInput: ThreadManagementInterruptInput = {
      projectId: input.projectId,
      commandId: input.commandId,
      threadId,
      ...(input.runId === null ? {} : { runId: input.runId }),
    };
    return yield* tm.interruptThread(interruptInput);
  });

  const probeDelivery = Effect.fn("ThreadBridge.probeDelivery")(function* (input: {
    readonly threadId: ThreadId;
    readonly commandId: CommandId;
    readonly runId: string | null;
  }) {
    const receipt = yield* tm.hasReceipt(input.commandId);
    if (!receipt) {
      // No dispatch receipt: safe to send only when no run id was ever recorded.
      return {
        receipt: false,
        status: input.runId === null ? "neverSent" : "uncertain",
      } satisfies DeliveryProbe;
    }
    if (input.runId === null) {
      // A receipt without a recorded run id: the outcome record was lost.
      return { receipt: true, status: "missing" } satisfies DeliveryProbe;
    }
    const records = yield* tm
      .getThreadRecords(input.threadId, ["runs"])
      .pipe(Effect.orElseSucceed(() => null));
    const run =
      records === null ? undefined : records.runs.find((candidate) => candidate.id === input.runId);
    return { receipt: true, status: run?.status ?? "missing" } satisfies DeliveryProbe;
  });

  return ThreadBridge.of({
    deliver,
    ensureRouterThread,
    ensureAdvisorThread,
    interrupt,
    probeDelivery,
  });
});

export const layer = Layer.effect(ThreadBridge, make);
