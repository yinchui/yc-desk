import {
  EnvironmentId,
  type ModelSelection,
  type OrchestrationV2Actor,
  type OrchestrationV2CreationSource,
  ProjectId,
  type ThreadToolOverrides,
} from "@t3tools/contracts";
import * as Clock from "effect/Clock";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Result from "effect/Result";
import * as Schema from "effect/Schema";

import { memberThreadId, sendCommandId } from "./Delivery.ts";
import { type Claim } from "./FileClaims.ts";
import * as FileLeaseStore from "./FileLeaseStore.ts";
import * as PolicyStore from "./PolicyStore.ts";
import { ready, validateGraph } from "./ReadyTasks.ts";
import * as TeamStore from "./TeamStore.ts";
import * as ThreadBridge from "./ThreadBridge.ts";

/** A minimal member view B9 consumes; C12 maps a confirmed roster into it. */
export type MemberRef = { readonly id: string; readonly instance: string; readonly level: number };

/** Direct write is safe only when the provider enforces isolation or the task never writes. */
export type WriteMode = "direct" | FileLeaseStore.UnenforcedWriteMode;

/**
 * B7 ruling: when the provider cannot enforce file isolation, a writing task must never touch the
 * shared tree directly; pick an isolated copy by default (the only alternative the shared tree
 * allows is a controlled merge, reserved for an explicitly mergeable scope).
 */
export function chooseWriteMode(enforcesIsolation: boolean, claims: readonly Claim[]): WriteMode {
  if (enforcesIsolation || claims.every((claim) => !claim.write)) return "direct";
  return "isolated-copy";
}

/** A short question routes straight to delivery; longer directives break down into tasks. */
export function isSimple(text: string): boolean {
  const trimmed = text.trim();
  return trimmed.length <= 200 && /[?？]$/.test(trimmed);
}

/** The single recipient for a direct delivery; null means the user must name one. */
export function directDeliveryTarget(
  members: readonly string[],
  leader: string | null,
): string | null {
  if (leader !== null) return leader;
  return members.length === 1 ? members[0]! : null;
}

/** plan-shared runBatch shape: parallel `send` over the first `slots` jobs, failures isolated. */
const runBatch = <A, B, E>(
  jobs: readonly A[],
  send: (job: A) => Effect.Effect<B, E>,
  slots: number,
) =>
  Effect.forEach(jobs.slice(0, Math.max(0, slots)), (job) => Effect.result(send(job)), {
    concurrency: Math.max(1, slots),
  });

/** Bounds the direct-delivery id to a short deterministic digest, never the raw text. */
const hashDirect = (text: string): string => {
  let hash = 0x811c9dc5;
  for (let i = 0; i < text.length; i++) {
    hash ^= text.charCodeAt(i);
    hash = Math.imul(hash, 0x01000193);
  }
  return (hash >>> 0).toString(16);
};

export type PlannerBreakdown = { readonly tasks: readonly TeamStore.NewTask[] };

export class Planner extends Context.Service<
  Planner,
  {
    /** Structured breakdown for a complex request; null means no safe planner is available. */
    readonly plan: (input: {
      readonly text: string;
      readonly members: readonly string[];
      readonly leader: string | null;
    }) => Effect.Effect<PlannerBreakdown | null>;
  }
>()("t3/team/Scheduler/Planner") {}

const plannerOff = {
  plan: Effect.fn("Planner.plan")(function* () {
    return yield* Effect.succeed(null);
  }),
};
export const plannerUnavailable = Layer.succeed(Planner, plannerOff);

/** The editable manual fallback: one task owned by the leader (or the only member). */
export function manualBreakdown(
  text: string,
  members: readonly string[],
  leader: string | null,
): PlannerBreakdown {
  const owner = leader ?? members[0] ?? null;
  return {
    tasks:
      owner === null
        ? []
        : [{ id: "task-1", title: text, member: owner, deps: [], reviewer: leader, files: [] }],
  };
}

/**
 * Validates a breakdown against the same-room members before persistence. Returns a problem tag,
 * or null when valid.
 */
export function validateBreakdown(
  tasks: readonly TeamStore.NewTask[],
  members: readonly string[],
): string | null {
  if (tasks.length === 0) return "empty";
  if (new Set(tasks.map((t) => t.id)).size !== tasks.length) return "duplicate";
  try {
    validateGraph(tasks);
  } catch (error) {
    return (error as Error).message;
  }
  for (const task of tasks) {
    if (!members.includes(task.member)) return "member";
    if (task.reviewer !== null && !members.includes(task.reviewer)) return "reviewer";
  }
  return null;
}

export class SchedulerRuntime extends Context.Service<
  SchedulerRuntime,
  {
    readonly wholeMachineSlots: () => Effect.Effect<number>;
    readonly perInstanceSlots: (instance: string) => Effect.Effect<number>;
    readonly isolationEnforced: () => Effect.Effect<boolean>;
    /** Provider enforcement capability for policy checks; fail closed (all false) when unknown. */
    readonly providerCapability: (
      instance: string,
    ) => Effect.Effect<PolicyStore.ProviderCapability>;
  }
>()("t3/team/Scheduler/SchedulerRuntime") {}

const runtimeDefault = {
  wholeMachineSlots: Effect.fn("SchedulerRuntime.wholeMachineSlots")(function* () {
    return yield* Effect.succeed(1);
  }),
  perInstanceSlots: Effect.fn("SchedulerRuntime.perInstanceSlots")(function* (_instance: string) {
    return yield* Effect.succeed(1);
  }),
  isolationEnforced: Effect.fn("SchedulerRuntime.isolationEnforced")(function* () {
    return yield* Effect.succeed(true);
  }),
  providerCapability: Effect.fn("SchedulerRuntime.providerCapability")(function* (
    _instance: string,
  ) {
    return yield* Effect.succeed({
      runtimeMode: false,
      toolAllowlist: false,
      resourceBounds: false,
    });
  }),
};
export const defaultRuntime = Layer.succeed(SchedulerRuntime, runtimeDefault);

export type DispatchRequest = {
  readonly scope: TeamStore.TeamScope;
  readonly text: string;
  readonly members: readonly MemberRef[];
  readonly leader: string | null;
  readonly environmentId: EnvironmentId;
  readonly projectId: ProjectId;
  readonly modelSelection: ModelSelection;
  readonly branch: string | null;
  readonly worktreePath: string | null;
  readonly toolOverrides?: ThreadToolOverrides;
  readonly createdBy: OrchestrationV2Actor;
  readonly creationSource: OrchestrationV2CreationSource;
  /** A client-edited manual breakdown; the planner is skipped when one is provided. */
  readonly plannedTasks?: readonly TeamStore.NewTask[];
  /** Resolved recipients; narrows planning and owns the manual breakdown. */
  readonly recipients?: readonly string[];
};

export type StartedTask = { readonly task: TeamStore.TaskRecord; readonly writeMode: WriteMode };

/** A claimed task plus the isolation checkout its delivery must use. */
type ClaimedTask = StartedTask & {
  readonly branch: string | null;
  readonly worktreePath: string | null;
};

export type BlockedTask = { readonly id: string; readonly reason: string };

export type GraphResult = {
  readonly started: readonly StartedTask[];
  readonly queued: readonly string[];
  readonly blocked: readonly BlockedTask[];
};

export type DispatchResult =
  | { readonly kind: "direct"; readonly delivered: boolean }
  | ({ readonly kind: "graph" } & GraphResult);

export type CompleteInput = {
  readonly scope: TeamStore.TeamScope;
  readonly taskId: string;
  readonly attempt: number;
  readonly revision: number;
  readonly artifact: string;
};

export type FailInput = {
  readonly scope: TeamStore.TeamScope;
  readonly taskId: string;
  readonly attempt: number;
  readonly revision: number;
  readonly error: string;
};

export type ReviewInput = {
  readonly scope: TeamStore.TeamScope;
  readonly taskId: string;
  readonly attempt: number;
  readonly revision: number;
  readonly accepted: boolean;
  readonly opinion: string;
};

export class SchedulerValidationError extends Schema.TaggedError<SchedulerValidationError>()(
  "SchedulerValidationError",
  { problem: Schema.String },
) {
  override get message(): string {
    return `Task breakdown is invalid: ${this.problem}.`;
  }
}

export type SchedulerError =
  | SchedulerValidationError
  | TeamStore.TeamStoreError
  | ThreadBridge.ThreadBridgeError
  | PolicyStore.PolicyStoreError
  | FileLeaseStore.FileLeaseStoreError;

export class Scheduler extends Context.Service<
  Scheduler,
  {
    /** Plans (or falls back to a manual breakdown), persists, then claims and starts one batch. */
    readonly dispatch: (request: DispatchRequest) => Effect.Effect<DispatchResult, SchedulerError>;
    /** Claims and starts one batch of currently-ready tasks; no planning. */
    readonly drain: (request: DispatchRequest) => Effect.Effect<GraphResult, SchedulerError>;
    /** Member finished: running -> review, never accepted directly. */
    readonly complete: (
      input: CompleteInput,
    ) => Effect.Effect<TeamStore.TaskRecord, SchedulerError>;
    /** Member failed: claimed|running -> failed; releases the file lease. */
    readonly fail: (input: FailInput) => Effect.Effect<TeamStore.TaskRecord, SchedulerError>;
    /** Reviewer decision: accepted (releases dependents/leases) or rejected (attempt + 1). */
    readonly review: (input: ReviewInput) => Effect.Effect<TeamStore.ReviewResult, SchedulerError>;
  }
>()("t3/team/Scheduler") {}

/** One provisioned isolated checkout for a writing task, from the committed HEAD only. */
export type IsolationProvision = {
  readonly branch: string;
  readonly worktreePath: string;
};

export class DeskIsolationProvisioner extends Context.Service<
  DeskIsolationProvisioner,
  {
    readonly provision: (input: {
      readonly projectId: ProjectId;
      readonly workspace: string;
      readonly room: string;
      readonly taskId: string;
      readonly member: string;
      readonly attempt: number;
    }) => Effect.Effect<IsolationProvision | null, never>;
  }
>()("t3/team/Scheduler/DeskIsolationProvisioner") {}

/** Fail closed: without a provisioner, a writing task stays awaiting-isolation. */
export const isolationProvisionerUnavailable = Layer.succeed(DeskIsolationProvisioner, {
  provision: Effect.fn("DeskIsolationProvisioner.unavailable")(function* () {
    return yield* Effect.succeed(null);
  }),
});

const make = Effect.gen(function* () {
  const store = yield* TeamStore.TeamStore;
  const bridge = yield* ThreadBridge.ThreadBridge;
  const policy = yield* PolicyStore.PolicyStore;
  const leases = yield* FileLeaseStore.FileLeaseStore;
  const planner = yield* Planner;
  const runtime = yield* SchedulerRuntime;
  const provisioner = yield* Effect.serviceOption(DeskIsolationProvisioner);

  const memberOf = (request: DispatchRequest, id: string): MemberRef | undefined =>
    request.members.find((member) => member.id === id);

  const deliverRequestFor = (
    request: DispatchRequest,
    task: TeamStore.TaskRecord,
    branch: string | null,
    worktreePath: string | null,
  ): ThreadBridge.DeliverRequest => ({
    environmentId: request.environmentId,
    workspace: request.scope.workspace,
    room: request.scope.room,
    message: `task:${task.id}`,
    text: task.title,
    member: task.member,
    attempt: task.attempt,
    projectId: request.projectId,
    modelSelection: request.modelSelection,
    branch,
    worktreePath,
    ...(request.toolOverrides === undefined ? {} : { toolOverrides: request.toolOverrides }),
    createdBy: request.createdBy,
    creationSource: request.creationSource,
  });

  const claimInputFor = (
    request: DispatchRequest,
    task: TeamStore.TaskRecord,
    branch: string | null,
    worktreePath: string | null,
  ): TeamStore.ClaimTaskReserveInput => {
    const message = `task:${task.id}`;
    return {
      scope: request.scope,
      message,
      text: task.title,
      member: task.member,
      attempt: task.attempt,
      thread: memberThreadId(request.scope.workspace, request.scope.room, task.member),
      command: sendCommandId(
        request.scope.workspace,
        request.scope.room,
        message,
        task.member,
        task.attempt,
      ),
      projectId: request.projectId,
      modelSelection: request.modelSelection,
      branch,
      worktreePath,
      ...(request.toolOverrides === undefined ? {} : { toolOverrides: request.toolOverrides }),
      createdBy: request.createdBy,
      creationSource: request.creationSource,
      taskId: task.id,
      taskRevision: task.revision,
    };
  };

  const evaluatePolicy = Effect.fn("Scheduler.evaluatePolicy")(function* (
    request: DispatchRequest,
    task: TeamStore.TaskRecord,
  ) {
    const member = memberOf(request, task.member);
    const now = yield* Clock.currentTimeMillis;
    const provider = yield* runtime.providerCapability(member?.instance ?? "");
    return yield* policy.evaluate({
      workspace: request.scope.workspace,
      room: request.scope.room,
      level: member?.level ?? 1,
      write: task.files.some((claim) => claim.write),
      sensitive: false,
      planned: true,
      taskId: task.id,
      attempt: task.attempt,
      actionDigest: `${task.id}:${task.attempt}`,
      planVersion: 1,
      provider,
      now,
      executing: false,
    });
  });

  const startOne = Effect.fn("Scheduler.start")(function* (
    request: DispatchRequest,
    claimed: ClaimedTask,
  ) {
    const result = yield* bridge.deliver(
      deliverRequestFor(request, claimed.task, claimed.branch, claimed.worktreePath),
    );
    // `running` reflects an actual start, never the claim; a blocked send stays claimed.
    if (result.status === "sent" || result.status === "replayed") {
      const running = yield* store.startTask(request.scope, claimed.task.id, claimed.task.revision);
      return { task: running, writeMode: claimed.writeMode };
    }
    return null;
  });

  const claimAndStart = Effect.fn("Scheduler.claimAndStart")(function* (
    request: DispatchRequest,
    tasks: readonly TeamStore.TaskRecord[],
  ) {
    // B11 pause: while the room is paused no queued task may be claimed; queued stays queued.
    if (yield* store.isPaused(request.scope)) {
      return {
        started: [],
        queued: tasks.filter((task) => task.state === "queued").map((task) => task.id),
        blocked: [],
      };
    }
    const wholeMachine = yield* runtime.wholeMachineSlots();
    const isolation = yield* runtime.isolationEnforced();
    // Remaining capacity: the machine total minus tasks already holding a slot (workspace-wide).
    const active = yield* store.activeTaskCount(request.scope.workspace);
    const remaining = Math.max(0, wholeMachine - active);
    const jobs = tasks.map((t) => ({ id: t.id, member: t.member, deps: t.deps, state: t.state }));
    const readyIds = ready(jobs, remaining);

    const claimed: ClaimedTask[] = [];
    const queued: string[] = [];
    const blocked: BlockedTask[] = [];
    const instanceCount = new Map<string, number>();

    for (const id of readyIds) {
      const task = tasks.find((t) => t.id === id)!;
      const member = memberOf(request, task.member)!;
      const perInstance = yield* runtime.perInstanceSlots(member.instance);
      if ((instanceCount.get(member.instance) ?? 0) >= perInstance) {
        queued.push(id);
        continue;
      }
      const evaluation = yield* evaluatePolicy(request, task);
      // ask/deny stop the claim; the task stays queued until approval or a policy change.
      if (evaluation.verdict !== "run") {
        blocked.push({
          id,
          reason: evaluation.verdict === "deny" ? "denied" : "awaiting-approval",
        });
        continue;
      }
      // B7 isolation ruling: a writing task without an isolated target never touches the shared tree.
      const writeMode = chooseWriteMode(isolation, task.files);
      // The file lease is taken before provisioning: a conflicted task never orphans a
      // worktree, and an active lease is re-acquired (not queued) on later drains.
      const leaseState = yield* leases.acquire(
        { workspace: request.scope.workspace, room: request.scope.room, taskId: id },
        task.files,
      );
      if (leaseState === "queued") {
        queued.push(id);
        continue;
      }
      let branch = request.branch;
      let worktreePath = request.worktreePath;
      if (writeMode !== "direct" && worktreePath === null) {
        // Provision an isolated checkout from committed HEAD; a missing/failed provisioner
        // leaves the task blocked, never a direct shared-tree write.
        const provisioned = Option.isSome(provisioner)
          ? yield* provisioner.value.provision({
              projectId: request.projectId,
              workspace: request.scope.workspace,
              room: request.scope.room,
              taskId: id,
              member: task.member,
              attempt: task.attempt,
            })
          : null;
        if (provisioned === null) {
          blocked.push({ id, reason: "awaiting-isolation" });
          continue;
        }
        branch = provisioned.branch;
        worktreePath = provisioned.worktreePath;
      }
      const result = yield* store.claimTaskAndReserve(
        claimInputFor(request, task, branch, worktreePath),
      );
      if (result.task === null) {
        queued.push(id);
        continue;
      }
      instanceCount.set(member.instance, (instanceCount.get(member.instance) ?? 0) + 1);
      claimed.push({ task: result.task, writeMode, branch, worktreePath });
    }

    const started: StartedTask[] = [];
    if (claimed.length > 0) {
      const exits = yield* runBatch(claimed, (entry) => startOne(request, entry), wholeMachine);
      for (const exit of exits)
        if (Result.isSuccess(exit) && exit.success !== null) started.push(exit.success);
    }

    const after = yield* store.readTasks(request.scope);
    return {
      started,
      queued: [
        ...new Set([...queued, ...after.filter((t) => t.state === "queued").map((t) => t.id)]),
      ],
      blocked,
    };
  });

  const drain = Effect.fn("Scheduler.drain")(function* (request: DispatchRequest) {
    const tasks = yield* store.readTasks(request.scope);
    return yield* claimAndStart(request, tasks);
  });

  const dispatch = Effect.fn("Scheduler.dispatch")(function* (request: DispatchRequest) {
    const memberIds = request.members.map((member) => member.id);
    if (request.plannedTasks === undefined && isSimple(request.text)) {
      // The direct path is read-only (no file claims, no writes), so it bypasses policy and file
      // leases by construction; the delivery itself still goes through B8 ownership checks.
      const target = directDeliveryTarget(memberIds, request.leader);
      if (target === null) return { kind: "direct" as const, delivered: false };
      const direct: TeamStore.TaskRecord = {
        id: `direct:${hashDirect(request.text)}`,
        title: request.text,
        member: target,
        deps: [],
        reviewer: null,
        files: [],
        state: "queued",
        attempt: 1,
        revision: 0,
        artifact: null,
        error: null,
      };
      const result = yield* bridge.deliver(
        deliverRequestFor(request, direct, request.branch, request.worktreePath),
      );
      return {
        kind: "direct" as const,
        delivered: result.status === "sent" || result.status === "replayed",
      };
    }
    // Resolved recipients narrow the planning scope and own the manual breakdown, so an
    // auto-routing pick is honored instead of an arbitrary first member.
    const targetIds =
      request.recipients === undefined
        ? memberIds
        : memberIds.filter((id) => request.recipients!.includes(id));
    const owner = request.recipients?.[0] ?? request.leader;
    const planned =
      request.plannedTasks !== undefined
        ? ({ tasks: request.plannedTasks } satisfies PlannerBreakdown)
        : yield* planner.plan({
            text: request.text,
            members: targetIds,
            leader: owner,
          });
    const breakdown = planned ?? manualBreakdown(request.text, targetIds, owner);
    const problem = validateBreakdown(breakdown.tasks, targetIds);
    if (problem !== null) return yield* new SchedulerValidationError({ problem });
    yield* store.createTasks(request.scope, breakdown.tasks);
    const graph = yield* drain(request);
    return { kind: "graph" as const, ...graph };
  });

  const complete = Effect.fn("Scheduler.complete")(function* (input: CompleteInput) {
    return yield* store.finishTask(
      input.scope,
      input.taskId,
      input.attempt,
      input.revision,
      input.artifact,
    );
  });

  const fail = Effect.fn("Scheduler.fail")(function* (input: FailInput) {
    const failed = yield* store.failTask(
      input.scope,
      input.taskId,
      input.attempt,
      input.revision,
      input.error,
    );
    // Only a real transition to `failed` releases the lease; a stale-attempt no-op keeps it.
    if (failed.state === "failed") {
      yield* leases.release(
        { workspace: input.scope.workspace, room: input.scope.room, taskId: input.taskId },
        { terminal: true },
      );
    }
    return failed;
  });

  const review = Effect.fn("Scheduler.review")(function* (input: ReviewInput) {
    const result = yield* store.reviewTask(
      input.scope,
      input.taskId,
      input.attempt,
      input.revision,
      input.accepted,
      input.opinion,
    );
    // Only an actual accept/requeue releases the lease; duplicate/stale reviews keep it.
    if (result.changed) {
      yield* leases.release(
        { workspace: input.scope.workspace, room: input.scope.room, taskId: input.taskId },
        { terminal: true },
      );
    }
    return result;
  });

  return Scheduler.of({ dispatch, drain, complete, fail, review });
});

export const layer = Layer.effect(Scheduler, make);
