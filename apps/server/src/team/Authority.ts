export type Mode = "B" | "C";
export type Verdict = "deny" | "ask" | "run";

/**
 * One authorization decision for an action. The surrounding authority layer
 * fills `allowed`, `inWindow`, `planned`, and `approved` from the persisted
 * policy, provider enforcement capability, and bound approvals; this function
 * only maps them to a verdict.
 */
export type Policy = {
  /** Effective permission mode. B removes only the step-by-step confirmation. */
  readonly mode: Mode;
  /** Member/task level: 0 read-only, 1 each-write approval, 2 plan-then-run, 3 current goal, 4 deadline-bounded. */
  readonly level: number;
  /** Provider-enforceable bounds and user prohibitions hold for this action. */
  readonly allowed: boolean;
  /** The action mutates the workspace. */
  readonly write: boolean;
  /** The action is sensitive and always needs a bound, unexpired approval. */
  readonly sensitive: boolean;
  /** A matching approval already binds this exact action. */
  readonly approved: boolean;
  /** The action falls inside the approved plan (or current goal). */
  readonly planned: boolean;
  /** The action is inside the deadline / completion window (L4). */
  readonly inWindow: boolean;
};

export function authorize(p: Policy): Verdict {
  if (!p.allowed || !p.inWindow || (p.level === 0 && p.write)) return "deny";
  if (p.sensitive && !p.approved) return "ask";
  if (p.level === 3 && p.write && !p.planned && !p.approved) return "ask";
  if (p.mode === "B" || !p.write || p.approved) return "run";
  return p.level === 1 || (p.level === 2 && !p.planned) ? "ask" : "run";
}

/** Default-C policy: read-only, inside window, no bound approval, no plan. */
export function defaultPolicy(overrides: Partial<Policy> = {}): Policy {
  return {
    mode: "C",
    level: 1,
    allowed: true,
    write: false,
    sensitive: false,
    approved: false,
    planned: false,
    inWindow: true,
    ...overrides,
  };
}
