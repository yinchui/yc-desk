import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Schema from "effect/Schema";
import * as SqlClient from "effect/sql/SqlClient";
import * as SqlError from "effect/sql/SqlError";

import { authorize, type Mode, type Verdict } from "./Authority.ts";

export type UserActor = { readonly kind: "user"; readonly auth: string };
export type MemberActor = { readonly kind: "member"; readonly member: string };
export type RelayedActor = { readonly kind: "relayed"; readonly text: string };
export type Actor = UserActor | MemberActor | RelayedActor;

export type Restrictions = {
  readonly runtimeMode: string | null;
  readonly tools: ReadonlyArray<string>;
  readonly resourceBounds: string | null;
};

export type PolicyState = {
  readonly version: number;
  readonly mode: Mode;
  readonly level: number;
  readonly restrictions: Restrictions;
  readonly deadline: number | null;
  readonly completionCondition: string | null;
};

export type SetPolicyInput = {
  readonly actor: Actor;
  readonly workspace: string;
  readonly mode: Mode;
  readonly level?: number;
  readonly restrictions?: Restrictions;
  readonly deadline?: number | null;
  readonly completionCondition?: string | null;
};

export type ApprovalInput = {
  readonly actor: Actor;
  readonly workspace: string;
  readonly room: string;
  readonly taskId: string;
  readonly attempt: number;
  readonly actionDigest: string;
  readonly planVersion: number;
  readonly expiresAt: number;
};

export type ProviderCapability = {
  readonly runtimeMode: boolean;
  readonly toolAllowlist: boolean;
  readonly resourceBounds: boolean;
};

export type EvaluationInput = {
  readonly workspace: string;
  readonly room: string;
  readonly level: number;
  readonly write: boolean;
  readonly sensitive: boolean;
  readonly planned: boolean;
  readonly taskId: string | null;
  readonly attempt: number | null;
  readonly actionDigest: string | null;
  readonly planVersion: number | null;
  readonly provider: ProviderCapability;
  readonly now: number;
  /** Set when the L4 observable completion condition has been reached. */
  readonly completionSatisfied?: boolean;
  /** Set when the action is already running and only a stop request remains. */
  readonly executing?: boolean;
};

export type EvaluationResult = {
  readonly verdict: Verdict;
  /** True when a running action lost its authorization: ask the provider to stop; completed external effects cannot be undone. */
  readonly stopRequested: boolean;
};

export class PolicyStoreNotUserError extends Schema.TaggedError<PolicyStoreNotUserError>()(
  "PolicyStoreNotUserError",
  { workspace: Schema.String, kind: Schema.String },
) {
  override get message(): string {
    return `Policy for workspace ${this.workspace} only accepts authenticated user commands; rejected actor kind "${this.kind}".`;
  }
}

export class PolicyStoreInvalidLevelError extends Schema.TaggedError<PolicyStoreInvalidLevelError>()(
  "PolicyStoreInvalidLevelError",
  { workspace: Schema.String, level: Schema.Number },
) {
  override get message(): string {
    return `Policy level ${this.level} for workspace ${this.workspace} is outside 0-4.`;
  }
}

export class PolicyStoreMissingDeadlineError extends Schema.TaggedError<PolicyStoreMissingDeadlineError>()(
  "PolicyStoreMissingDeadlineError",
  { workspace: Schema.String },
) {
  override get message(): string {
    return `Level 4 policy for workspace ${this.workspace} requires a deadline or observable completion condition.`;
  }
}

export class PolicyStoreInvalidPolicyError extends Schema.TaggedError<PolicyStoreInvalidPolicyError>()(
  "PolicyStoreInvalidPolicyError",
  { workspace: Schema.String },
) {
  override get message(): string {
    return `Stored policy for workspace ${this.workspace} is not a valid policy record.`;
  }
}

export class PolicyStoreApprovalConflictError extends Schema.TaggedError<PolicyStoreApprovalConflictError>()(
  "PolicyStoreApprovalConflictError",
  { workspace: Schema.String, room: Schema.String, id: Schema.String },
) {
  override get message(): string {
    return `Approval ${this.id} for workspace ${this.workspace} was already recorded with a different body.`;
  }
}

export type PolicyStoreError =
  | PolicyStoreNotUserError
  | PolicyStoreInvalidLevelError
  | PolicyStoreMissingDeadlineError
  | PolicyStoreInvalidPolicyError
  | PolicyStoreApprovalConflictError
  | SqlError.SqlError;

type ApprovalRecord = {
  readonly taskId: string;
  readonly attempt: number;
  readonly actionDigest: string;
  readonly planVersion: number;
  readonly policyVersion: number;
  readonly expiresAt: number;
};

const DEFAULT_STATE: PolicyState = {
  version: 0,
  mode: "C",
  level: 1,
  restrictions: { runtimeMode: null, tools: [], resourceBounds: null },
  deadline: null,
  completionCondition: null,
};

const isRecord = (value: unknown): value is Record<string, unknown> =>
  typeof value === "object" && value !== null;
const isMode = (value: unknown): value is Mode => value === "B" || value === "C";
const isInt = (value: unknown): value is number =>
  typeof value === "number" && Number.isInteger(value);
const isLevel = (value: unknown): value is number => isInt(value) && value >= 0 && value <= 4;
const isFiniteNumber = (value: unknown): value is number =>
  typeof value === "number" && Number.isFinite(value);
const isStringOrNull = (value: unknown): value is string | null =>
  value === null || typeof value === "string";
const isStringArray = (value: unknown): value is string[] =>
  Array.isArray(value) && value.every((item) => typeof item === "string");

const parseState = (raw: string): PolicyState | null => {
  let value: unknown;
  try {
    value = JSON.parse(raw);
  } catch {
    return null;
  }
  if (isRecord(value) && Object.keys(value).length === 0) return DEFAULT_STATE;
  if (!isRecord(value)) return null;
  const { version, mode, level, restrictions, deadline, completionCondition } = value;
  if (!isInt(version) || version <= 0 || !isMode(mode) || !isLevel(level)) return null;
  if (!isRecord(restrictions)) return null;
  const { runtimeMode, tools, resourceBounds } = restrictions;
  if (!isStringOrNull(runtimeMode) || !isStringArray(tools) || !isStringOrNull(resourceBounds)) {
    return null;
  }
  if (deadline !== null && !isFiniteNumber(deadline)) return null;
  if (
    completionCondition !== undefined &&
    completionCondition !== null &&
    typeof completionCondition !== "string"
  ) {
    return null;
  }
  return {
    version,
    mode,
    level,
    restrictions: { runtimeMode, tools, resourceBounds },
    deadline,
    completionCondition: completionCondition ?? null,
  };
};

const parseApproval = (raw: string): ApprovalRecord | null => {
  let value: unknown;
  try {
    value = JSON.parse(raw);
  } catch {
    return null;
  }
  if (!isRecord(value)) return null;
  const { taskId, attempt, actionDigest, planVersion, policyVersion, expiresAt } = value;
  if (typeof taskId !== "string") return null;
  if (!isInt(attempt)) return null;
  if (typeof actionDigest !== "string") return null;
  if (!isInt(planVersion)) return null;
  // Version 0 is the default un-configured policy (C/level 1); approvals bound to it
  // stay valid until the first policy action bumps the version, matching `evaluate`'s
  // equality check against the loaded policy's version.
  if (!isInt(policyVersion) || policyVersion < 0) return null;
  if (!isFiniteNumber(expiresAt)) return null;
  return { taskId, attempt, actionDigest, planVersion, policyVersion, expiresAt };
};

const encodeJson = (value: unknown): string => JSON.stringify(value);

const approvalId = (
  taskId: string,
  attempt: number,
  actionDigest: string,
  planVersion: number,
  policyVersion: number,
  expiresAt: number,
) => `approve:${taskId}:${attempt}:${actionDigest}:${planVersion}:${policyVersion}:${expiresAt}`;

/** A write is allowed only when every declared restriction is provider-enforceable. */
const canEnforce = (provider: ProviderCapability, restrictions: Restrictions, write: boolean) => {
  if (!write) return true;
  if (restrictions.runtimeMode !== null && !provider.runtimeMode) return false;
  if (restrictions.tools.length > 0 && !provider.toolAllowlist) return false;
  if (restrictions.resourceBounds !== null && !provider.resourceBounds) return false;
  return true;
};

export class PolicyStore extends Context.Service<
  PolicyStore,
  {
    readonly setPolicy: (input: SetPolicyInput) => Effect.Effect<PolicyState, PolicyStoreError>;
    readonly approve: (input: ApprovalInput) => Effect.Effect<void, PolicyStoreError>;
    readonly evaluate: (
      input: EvaluationInput,
    ) => Effect.Effect<EvaluationResult, PolicyStoreError>;
  }
>()("t3/team/PolicyStore") {}

const make = Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;

  const isUser = (actor: Actor): actor is UserActor =>
    actor.kind === "user" && actor.auth.trim().length > 0;

  const loadPolicy = (workspace: string) =>
    sql<{ readonly policy: string }>`
      SELECT policy FROM yc_workspace WHERE workspace = ${workspace}`.pipe(
      Effect.flatMap((rows) => {
        const parsed = parseState(rows[0]?.policy ?? "{}");
        return parsed === null
          ? Effect.fail(new PolicyStoreInvalidPolicyError({ workspace }))
          : Effect.succeed(parsed);
      }),
    );

  const setPolicy = Effect.fn("PolicyStore.setPolicy")(function* (input: SetPolicyInput) {
    return yield* sql.withTransaction(
      Effect.gen(function* () {
        if (!isUser(input.actor)) {
          return yield* new PolicyStoreNotUserError({
            workspace: input.workspace,
            kind: input.actor.kind,
          });
        }
        const current = yield* loadPolicy(input.workspace);
        const level = input.level !== undefined ? input.level : current.level;
        const restrictions =
          input.restrictions !== undefined ? input.restrictions : current.restrictions;
        const deadline = input.deadline !== undefined ? input.deadline : current.deadline;
        const completionCondition =
          input.completionCondition !== undefined
            ? input.completionCondition
            : current.completionCondition;
        const normalizedCondition =
          typeof completionCondition === "string" && completionCondition.trim().length > 0
            ? completionCondition.trim()
            : null;
        if (!isLevel(level)) {
          return yield* new PolicyStoreInvalidLevelError({ workspace: input.workspace, level });
        }
        if (level === 4 && deadline === null && normalizedCondition === null) {
          return yield* new PolicyStoreMissingDeadlineError({ workspace: input.workspace });
        }
        const next: PolicyState = {
          version: current.version + 1,
          mode: input.mode,
          level,
          restrictions,
          deadline,
          completionCondition: normalizedCondition,
        };
        yield* sql`
          INSERT INTO yc_workspace (workspace, revision, mode, policy)
          VALUES (${input.workspace}, 0, 'new', ${encodeJson(next)})
          ON CONFLICT(workspace) DO UPDATE SET policy = excluded.policy`;
        return next;
      }),
    );
  });

  const approve = Effect.fn("PolicyStore.approve")(function* (input: ApprovalInput) {
    return yield* sql.withTransaction(
      Effect.gen(function* () {
        if (!isUser(input.actor)) {
          return yield* new PolicyStoreNotUserError({
            workspace: input.workspace,
            kind: input.actor.kind,
          });
        }
        const current = yield* loadPolicy(input.workspace);
        const record: ApprovalRecord = {
          taskId: input.taskId,
          attempt: input.attempt,
          actionDigest: input.actionDigest,
          planVersion: input.planVersion,
          policyVersion: current.version,
          expiresAt: input.expiresAt,
        };
        const id = approvalId(
          record.taskId,
          record.attempt,
          record.actionDigest,
          record.planVersion,
          record.policyVersion,
          record.expiresAt,
        );
        const body = encodeJson(record);
        const existing = yield* sql<{ readonly body: string }>`
          SELECT body FROM yc_event
          WHERE workspace = ${input.workspace} AND room = ${input.room} AND id = ${id}`;
        if (existing.length > 0) {
          if (existing[0]!.body === body) return;
          return yield* new PolicyStoreApprovalConflictError({
            workspace: input.workspace,
            room: input.room,
            id,
          });
        }
        yield* sql`
          INSERT INTO yc_event (workspace, room, id, body)
          VALUES (${input.workspace}, ${input.room}, ${id}, ${body})
          ON CONFLICT(workspace, room, id) DO NOTHING`;
        return;
      }),
    );
  });

  const evaluate = Effect.fn("PolicyStore.evaluate")(function* (input: EvaluationInput) {
    const current = yield* loadPolicy(input.workspace);
    if (!isLevel(input.level)) {
      return yield* new PolicyStoreInvalidLevelError({
        workspace: input.workspace,
        level: input.level,
      });
    }
    const level = Math.min(input.level, current.level);
    let approved = false;
    if (
      input.taskId !== null &&
      input.attempt !== null &&
      input.actionDigest !== null &&
      input.planVersion !== null
    ) {
      const taskId = input.taskId;
      const attempt = input.attempt;
      const actionDigest = input.actionDigest;
      const planVersion = input.planVersion;
      const rows = yield* sql<{ readonly body: string }>`
        SELECT body FROM yc_event
        WHERE workspace = ${input.workspace} AND room = ${input.room}
          AND id LIKE 'approve:%'`;
      approved = rows.some((row) => {
        const record = parseApproval(row.body);
        return (
          record !== null &&
          record.taskId === taskId &&
          record.attempt === attempt &&
          record.actionDigest === actionDigest &&
          record.planVersion === planVersion &&
          record.policyVersion === current.version &&
          record.expiresAt > input.now
        );
      });
    }
    const allowed = canEnforce(input.provider, current.restrictions, input.write);
    const completionReached =
      current.level === 4 &&
      current.completionCondition !== null &&
      input.completionSatisfied === true;
    const inWindow =
      !completionReached && (current.deadline === null || input.now <= current.deadline);
    const verdict = authorize({
      mode: current.mode,
      level,
      allowed,
      write: input.write,
      sensitive: input.sensitive,
      approved,
      planned: input.planned,
      inWindow,
    });
    return { verdict, stopRequested: (input.executing ?? false) && verdict === "deny" };
  });

  return PolicyStore.of({ setPolicy, approve, evaluate });
});

export const layer = Layer.effect(PolicyStore, make);
