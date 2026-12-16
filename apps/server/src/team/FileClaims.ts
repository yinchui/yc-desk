/** One file (or directory) a task touches, and whether it writes to it. */
export type Claim = {
  readonly path: string;
  readonly write: boolean;
};

/** Normalize a Windows path for comparison: forward slashes, no trailing slash, lowercased. */
const normalizeClaimPath = (path: string): string =>
  path.replaceAll("\\", "/").replace(/\/+$/, "").toLowerCase();

/**
 * Two claims conflict when they name the same path, or one names a directory
 * that contains the other, and at least one side writes. Read-only claims
 * never conflict, so parallel readers and disjoint outputs may coexist.
 */
export function conflict(a: Claim, b: Claim): boolean {
  const x = `${normalizeClaimPath(a.path)}/`;
  const y = `${normalizeClaimPath(b.path)}/`;
  return (a.write || b.write) && (x.startsWith(y) || y.startsWith(x));
}

/** True when `claim` conflicts with any claim in `others`. */
export function conflictsAny(claim: Claim, others: readonly Claim[]): boolean {
  return others.some((other) => conflict(claim, other));
}

/** Deterministic order: normalized path, then original path, then write flag. */
export function sortClaims(claims: readonly Claim[]): readonly Claim[] {
  return [...claims].sort((a, b) => {
    const na = normalizeClaimPath(a.path);
    const nb = normalizeClaimPath(b.path);
    if (na !== nb) return na < nb ? -1 : 1;
    if (a.path !== b.path) return a.path < b.path ? -1 : 1;
    return Number(a.write) - Number(b.write);
  });
}
