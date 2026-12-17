import { EnvironmentId, ProjectId, RunId } from "@t3tools/contracts";
import * as Clock from "effect/Clock";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Predicate from "effect/Predicate";
import * as Schema from "effect/Schema";

import * as FileLeaseStore from "./FileLeaseStore.ts";
import { memberThreadId, sendCommandId } from "./Delivery.ts";
import * as PolicyStore from "./PolicyStore.ts";
import * as TeamStore from "./TeamStore.ts";
import * as ThreadBridge from "./ThreadBridge.ts";

/** The four recovery dispositions: in-flight, done, unknown side effects, or safe to send. */
export type ReconcileStatus = "active" | "terminal" | "uncertain" | "dispatch";

const ACTIVE_STATUSES: ReadonlySet<string> = new Set([
  "preparing",
  "starting",
  "running",
  "waiting",
  "queued",
  "claimed",
  "stopping",
  "sent",
]);
const TERMINAL_STATUSES: ReadonlySet<string> = new Set([
  "completed",
  "failed",
  "cancelled",
  "interrupted",
  "rolled_back",
  "accepted",
  "released",
]);
const DISPATCHABLE_STATUSES: ReadonlySet<string> = new Set(["neverSent", "pending"]);

/**
 * Maps a persisted status + dispatch receipt to one recovery disposition. `neverSent`/`pending`
 * are the only records safe to (re)send, and only without a receipt; a lost receipt or an
 * in-call-window status stays uncertain so side effects are never replayed blindly.
 */
export function reconcile(status: string, receipt: boolean): ReconcileStatus {
  if (ACTIVE_STATUSES.has(status)) return "active";
  if (TERMINAL_STATUSES.has(status)) return "terminal";
  if (!receipt && DISPATCHABLE_STATUSES.has(status)) return "dispatch";
  return "uncertain";
}

/** An ACP session resume failure; the caller must retry in the same session, never replace it. */
export class RecoveryRetrySameSessionError extends Schema.TaggedError<RecoveryRetrySameSessionError>()(
  "RecoveryRetrySameSessionError",
  { workspace: Schema.String, room: Schema.String, operation: Schema.String },
) {
  override get message(): string {
    return `Recovery ${this.operation} for room ${this.room} must be retried in the same provider session; no replacement session or thread was started.`;
  }
}

export class RecoveryReassignNotStoppedError extends Schema.TaggedError<RecoveryReassignNotStoppedError>()(
  "RecoveryReassignNotStoppedError",
  { workspace: Schema.String, room: Schema.String, id: Schema.String, state: Schema.String },
) {
  override get message(): string {
    return `Task ${this.id} is ${this.state}; stop and confirm its run before reassigning.`;
  }
}

export class RecoveryNotAuthorizedError extends Schema.TaggedError<RecoveryNotAuthorizedError>()(
  "RecoveryNotAuthorizedError",
  { workspace: Schema.String, room: Schema.String, verdict: Schema.String },
) {
  override get message(): string {
    return `Policy reauthorization returned ${this.verdict}; the reassignment was not authorized.`;
  }
}

export type RecoveryError =
  | RecoveryRetrySameSessionError
  | RecoveryReassignNotStoppedError
  | RecoveryNotAuthorizedError
  | TeamStore.TeamStoreError
  | ThreadBridge.ThreadBridgeError
  | PolicyStore.PolicyStoreError
  | FileLeaseStore.FileLeaseStoreError;

/** The authenticated scope a recovery operation runs in. */
export type RecoveryScope = {
  readonly scope: TeamStore.TeamScope;
  readonly environmentId: EnvironmentId;
  readonly projectId: ProjectId;
};

/** The member/policy context a resume or reassign reauthorizes against. */
export type ReauthorizeContext = {
  readonly level: number;
  readonly provider: PolicyStore.ProviderCapability;
};

export type PauseInput = RecoveryScope;
export type ResumeInput = RecoveryScope & { readonly reauthorize?: ReauthorizeContext };
export type CancelInput = RecoveryScope & { readonly taskId: string };
export type ReassignInput = RecoveryScope & {
  readonly taskId: string;
  readonly revision: number;
  readonly member: string;
  readonly reauthorize?: ReauthorizeContext;
};
export type RecoverInput = RecoveryScope;

export type PauseTaskOutcome =
  | { readonly id: string; readonly kind: "stopping" }
  | { readonly id: string; readonly kind: "terminal" }
  | { readonly id: string; readonly kind: "still-running" }
  | { readonly id: string; readonly kind: "not-running" };

export type PauseResult = {
  /** False when the room was already paused (idempotent no-op). */
  readonly closed: boolean;
  readonly tasks: readonly PauseTaskOutcome[];
};

export type ResumeResult = {
  readonly reopened: boolean;
  readonly denied: readonly string[];
};

export type RecoverResult = {
  readonly dispatched: number;
  readonly terminal: number;
  readonly active: number;
  readonly uncertain: number;
};

export class Recovery extends Context.Service<
  Recovery,
  {
    /** Closes new claims, then interrupts every started/claimed/running task's run. */
    readonly pause: (input: PauseInput) => Effect.Effect<PauseResult, RecoveryError>;
    /** Stops one task's run; idempotent for an already-stopping/terminal task. */
    readonly cancel: (input: CancelInput) => Effect.Effect<PauseTaskOutcome, RecoveryError>;
    /** Reauthorizes queued tasks, then reopens claims when none are denied. */
    readonly resume: (input: ResumeInput) => Effect.Effect<ResumeResult, RecoveryError>;
    /** Reassigns a stopped task to a new member with a fresh attempt, after reauthorization. */
    readonly reassign: (input: ReassignInput) => Effect.Effect<TeamStore.TaskRecord, RecoveryError>;
    /** Restart reconciliation: dispatches only proven neverSent/pending records, never uncertain. */
    readonly recover: (input: RecoverInput) => Effect.Effect<RecoverResult, RecoveryError>;
  }
>()("t3/team/Recovery") {}

/** These failures mean a native session resume failed; starting a replacement would split it. */
const isSameSessionRecoveryError = (error: unknown): boolean =>
  Predicate.isTagged(error, "AcpRequestError") ||
  Predicate.isTagged(error, "ProviderAdapterResumeThreadError");

const isOwnershipError = Schema.is(ThreadBridge.ThreadBridgeOwnershipError);

/** Fail-closed reauthorization context: L1 (each-write approval) and no provider enforcement. */
const DEFAULT_REAUTHORIZE: ReauthorizeContext = {
  level: 1,
  provider: { runtimeMode: false, toolAllowlist: false, resourceBounds: false },
};

const make = Effect.gen(function* () {
  const store = yield* TeamStore.TeamStore;
  const bridge = yield* ThreadBridge.ThreadBridge;
  const leases = yield* FileLeaseStore.FileLeaseStore;
  const policy = yield* PolicyStore.PolicyStore;

  const leaseKey = (scope: TeamStore.TeamScope, taskId: string) => ({
    workspace: scope.workspace,
    room: scope.room,
    taskId,
  });

  const taskAttempt = (
    scope: TeamStore.TeamScope,
    task: TeamStore.TaskRecord,
  ): TeamStore.Attempt => ({
    workspace: scope.workspace,
    room: scope.room,
    message: `task:${task.id}`,
    member: task.member,
    attempt: task.attempt,
    revision: 0,
  });

  const reauthorizeTask = Effect.fnUntraced(function* (
    scope: TeamStore.TeamScope,
    task: TeamStore.TaskRecord,
    context: ReauthorizeContext,
  ) {
    const now = yield* Clock.currentTimeMillis;
    return yield* policy.evaluate({
      workspace: scope.workspace,
      room: scope.room,
      level: context.level,
      write: task.files.some((claim) => claim.write),
      sensitive: false,
      planned: true,
      taskId: task.id,
      attempt: task.attempt,
      actionDigest: `${task.id}:${task.attempt}`,
      planVersion: 1,
      provider: context.provider,
      now,
      executing: false,
    });
  });

  const interruptOne = Effect.fnUntraced(function* (input: PauseInput, task: TeamStore.TaskRecord) {
    const delivery = yield* store.deliveryState(taskAttempt(input.scope, task));
    const commandId = ThreadBridge.interruptCommandId(
      input.scope.workspace,
      input.scope.room,
      task.id,
      task.member,
      task.attempt,
    );
    const interrupt = bridge.interrupt({
      environmentId: input.environmentId,
      projectId: input.projectId,
      scope: input.scope,
      member: task.member,
      commandId,
      runId:
        delivery?.run === null || delivery?.run === undefined ? null : RunId.make(delivery.run),
    });
    const result = yield* interrupt.pipe(
      Effect.map((value) => ({ kind: "ok" as const, value })),
      Effect.catch((error) => Effect.succeed({ kind: "error" as const, error })),
    );
    if (result.kind === "error") {
      if (isSameSessionRecoveryError(result.error)) {
        return yield* new RecoveryRetrySameSessionError({
          workspace: input.scope.workspace,
          room: input.scope.room,
          operation: "pause",
        });
      }
      // Ownership/scope failures are real errors, not "still running"; surface them.
      if (isOwnershipError(result.error)) {
        return yield* result.error;
      }
      // No interrupt capability, or the provider refused: report the truth, never claim success.
      return { id: task.id, kind: "still-running" as const };
    }
    const outcome = result.value;
    if (outcome.type === "already_terminal") {
      const failed = yield* store.failTask(
        input.scope,
        task.id,
        task.attempt,
        task.revision,
        "stopped",
      );
      if (failed.state === "failed") {
        yield* leases.release(leaseKey(input.scope, task.id), { terminal: true });
      }
      return { id: task.id, kind: "terminal" as const };
    }
    // interrupt_requested (and a no_active_run with nothing confirmed) stays stopping: the lease
    // is released only after a confirmed terminal stop.
    yield* store.stopTask(input.scope, task.id, task.revision);
    return { id: task.id, kind: "stopping" as const };
  });

  const pause = Effect.fn("Recovery.pause")(function* (input: PauseInput) {
    if (yield* store.isPaused(input.scope)) {
      return { closed: false, tasks: [] as PauseTaskOutcome[] };
    }
    // Close new claims first, before touching any started run.
    yield* store.setPaused(input.scope, true);
    const tasks = yield* store.readTasks(input.scope);
    const active = tasks.filter((task) => task.state === "claimed" || task.state === "running");
    const outcomes = yield* Effect.forEach(active, (task) => interruptOne(input, task), {
      discard: false,
    });
    return { closed: true, tasks: outcomes };
  });

  const cancel = Effect.fn("Recovery.cancel")(function* (input: CancelInput) {
    const task = yield* store.readTask(input.scope, input.taskId);
    if (task.state === "queued" || task.state === "blocked") {
      // A task that never started is cancelled in place; its lease is released only on this
      // confirmed terminal transition.
      yield* store.cancelTask(input.scope, task.id, task.attempt, task.revision, "stopped");
      yield* leases.release(leaseKey(input.scope, task.id), { terminal: true });
      return { id: task.id, kind: "terminal" as const };
    }
    if (task.state === "stopping") {
      // A previous stop request only reached "stopping". Probe the provider run: if it is
      // terminal (or there was no run), finalize the stop; otherwise interrupt again.
      const delivery = yield* store.deliveryState(taskAttempt(input.scope, task));
      const probe = yield* bridge.probeDelivery({
        threadId: memberThreadId(input.scope.workspace, input.scope.room, task.member),
        commandId: sendCommandId(
          input.scope.workspace,
          input.scope.room,
          `task:${task.id}`,
          task.member,
          task.attempt,
        ),
        runId: delivery?.run ?? null,
      });
      if (
        TERMINAL_STATUSES.has(probe.status) ||
        probe.status === "missing" ||
        probe.status === "neverSent"
      ) {
        const failed = yield* store.failTask(
          input.scope,
          task.id,
          task.attempt,
          task.revision,
          "stopped",
        );
        if (failed.state === "failed") {
          yield* leases.release(leaseKey(input.scope, task.id), { terminal: true });
        }
        return { id: task.id, kind: "terminal" as const };
      }
      if (probe.status === "running" || probe.status === "queued") {
        return yield* interruptOne(input, task);
      }
      return { id: task.id, kind: "stopping" as const };
    }
    if (task.state !== "claimed" && task.state !== "running") {
      return { id: task.id, kind: "not-running" as const };
    }
    return yield* interruptOne(input, task);
  });

  const resume = Effect.fn("Recovery.resume")(function* (input: ResumeInput) {
    const context = input.reauthorize ?? DEFAULT_REAUTHORIZE;
    const tasks = yield* store.readTasks(input.scope);
    const requeueable = tasks.filter((task) => task.state === "queued" || task.state === "blocked");
    const denied: string[] = [];
    for (const task of requeueable) {
      const result = yield* reauthorizeTask(input.scope, task, context);
      if (result.verdict === "deny") denied.push(task.id);
    }
    if (denied.length > 0) return { reopened: false, denied };
    yield* store.setPaused(input.scope, false);
    return { reopened: true, denied: [] };
  });

  const reassign = Effect.fn("Recovery.reassign")(function* (input: ReassignInput) {
    const task = yield* store.readTask(input.scope, input.taskId);
    if (task.revision !== input.revision) {
      return yield* new TeamStore.TeamStoreTaskRevisionConflictError({
        workspace: input.scope.workspace,
        room: input.scope.room,
        id: input.taskId,
        revision: input.revision,
        actual: task.revision,
      });
    }
    if (task.state === "claimed" || task.state === "running" || task.state === "stopping") {
      return yield* new RecoveryReassignNotStoppedError({
        workspace: input.scope.workspace,
        room: input.scope.room,
        id: input.taskId,
        state: task.state,
      });
    }
    const context = input.reauthorize ?? DEFAULT_REAUTHORIZE;
    const verdict = yield* reauthorizeTask(input.scope, task, context);
    if (verdict.verdict !== "run") {
      return yield* new RecoveryNotAuthorizedError({
        workspace: input.scope.workspace,
        room: input.scope.room,
        verdict: verdict.verdict,
      });
    }
    return yield* store.reassignTask(input.scope, input.taskId, input.revision, input.member);
  });

  const requiresIsolationMetadata = Effect.fnUntraced(function* (
    scope: TeamStore.TeamScope,
    message: string,
  ) {
    if (!message.startsWith("task:")) return false;
    const taskId = message.slice("task:".length);
    // Direct deliveries (task:direct:<hash>) are read-only by construction and have no yc_task row.
    if (taskId.startsWith("direct:")) return false;
    const task = yield* store.readTask(scope, taskId).pipe(Effect.orElseSucceed(() => undefined));
    // A missing/corrupt task is treated as isolation-required: fail closed rather than dispatch.
    return task === undefined || task.files.some((claim) => claim.write);
  });

  const recover = Effect.fn("Recovery.recover")(function* (input: RecoverInput) {
    const deliveries = yield* store.readDeliveries(input.scope);
    let dispatched = 0;
    let terminal = 0;
    let active = 0;
    let uncertain = 0;
    for (const delivery of deliveries) {
      const probe = yield* bridge.probeDelivery({
        threadId: delivery.input.threadId,
        commandId: delivery.input.commandId,
        runId: delivery.run === null ? null : RunId.make(delivery.run),
      });
      const outcome = reconcile(probe.status, probe.receipt);
      switch (outcome) {
        case "active":
          active += 1;
          break;
        case "terminal":
          terminal += 1;
          break;
        case "uncertain":
          uncertain += 1;
          break;
        case "dispatch": {
          const modelSelection = delivery.input.modelSelection;
          if (modelSelection === undefined) {
            uncertain += 1;
            break;
          }
          // A write-task delivery whose isolation metadata was lost must not fall back to a
          // shared tree: reconstructing a plain non-isolated thread would void B7 isolation.
          if (
            (delivery.branch === undefined || delivery.worktreePath === undefined) &&
            (yield* requiresIsolationMetadata(input.scope, delivery.key.message))
          ) {
            uncertain += 1;
            break;
          }
          const request: ThreadBridge.DeliverRequest = {
            environmentId: input.environmentId,
            workspace: delivery.key.workspace,
            room: delivery.key.room,
            message: delivery.key.message,
            text: delivery.input.text,
            member: delivery.key.member,
            attempt: delivery.key.attempt,
            projectId: delivery.input.projectId,
            modelSelection,
            branch: delivery.branch ?? null,
            worktreePath: delivery.worktreePath ?? null,
            ...(delivery.toolOverrides === undefined
              ? {}
              : { toolOverrides: delivery.toolOverrides }),
            createdBy: delivery.input.createdBy,
            creationSource: delivery.input.creationSource,
          };
          const result = yield* bridge.deliver(request).pipe(
            Effect.map((value) => ({ kind: "ok" as const, value })),
            Effect.catch((error) => Effect.succeed({ kind: "error" as const, error })),
          );
          if (result.kind === "error") {
            if (isSameSessionRecoveryError(result.error)) {
              return yield* new RecoveryRetrySameSessionError({
                workspace: input.scope.workspace,
                room: input.scope.room,
                operation: "recover",
              });
            }
            uncertain += 1;
          } else {
            dispatched += 1;
          }
          break;
        }
      }
    }
    return { dispatched, terminal, active, uncertain };
  });

  return Recovery.of({ pause, cancel, resume, reassign, recover });
});

export const layer = Layer.effect(Recovery, make);
