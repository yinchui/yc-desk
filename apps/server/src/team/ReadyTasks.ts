/** A task-graph node as read from storage or a planner breakdown. */
export type Job = {
  readonly id: string;
  readonly member: string;
  readonly deps: readonly string[];
  readonly state: string;
};

/**
 * Validates one task graph: duplicate ids, missing dependencies and cycles all
 * fail closed before any selection or persistence.
 */
export function validateGraph(rows: readonly Pick<Job, "id" | "deps">[]): void {
  const map = new Map(rows.map((j) => [j.id, j] as const));
  if (map.size !== rows.length) throw Error("duplicate");
  const done = new Set<string>();
  const path = new Set<string>();
  const visit = (id: string) => {
    if (path.has(id)) throw Error("cycle");
    if (done.has(id)) return;
    const j = map.get(id);
    if (!j) throw Error("missing");
    path.add(id);
    j.deps.forEach(visit);
    path.delete(id);
    done.add(id);
  };
  rows.forEach((j) => visit(j.id));
}

/**
 * Returns the ids of tasks that can start now, in deterministic input order:
 * deps all accepted, own state queued, and the member is not busy. A busy
 * member is marked on selection so it is never picked twice in one batch.
 */
export function ready(rows: readonly Job[], limit: number): string[] {
  const map = new Map(rows.map((j) => [j.id, j] as const));
  if (map.size !== rows.length) throw Error("duplicate");
  const done = new Set<string>();
  const path = new Set<string>();
  const visit = (id: string) => {
    if (path.has(id)) throw Error("cycle");
    if (done.has(id)) return;
    const j = map.get(id);
    if (!j) throw Error("missing");
    path.add(id);
    j.deps.forEach(visit);
    path.delete(id);
    done.add(id);
  };
  rows.forEach((j) => visit(j.id));
  const busy = new Set(
    rows
      .filter((j) => ["claimed", "running", "stopping", "uncertain"].includes(j.state))
      .map((j) => j.member),
  );
  const out: string[] = [];
  for (const j of rows) {
    if (
      out.length < limit &&
      j.state === "queued" &&
      !busy.has(j.member) &&
      j.deps.every((id) => map.get(id)?.state === "accepted")
    ) {
      busy.add(j.member);
      out.push(j.id);
    }
  }
  return out;
}
