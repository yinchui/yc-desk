import * as Schema from "effect/Schema";

import { TrimmedNonEmptyString } from "./baseSchemas.ts";

export const DeskMember = Schema.Struct({
  id: TrimmedNonEmptyString,
  name: TrimmedNonEmptyString,
  role: TrimmedNonEmptyString,
  prompt: TrimmedNonEmptyString,
  instance: TrimmedNonEmptyString,
  model: TrimmedNonEmptyString,
  effort: Schema.optionalKey(TrimmedNonEmptyString),
  tools: Schema.Array(Schema.String),
  level: Schema.Int,
});

export const DeskRoster = Schema.Struct({
  members: Schema.Array(DeskMember),
  leader: Schema.NullOr(TrimmedNonEmptyString),
});

export type Member = typeof DeskMember.Type;
export type Roster = typeof DeskRoster.Type;

export function validRoster(r: Roster, ready: ReadonlySet<string>): boolean {
  const ids = new Set(r.members.map((m) => m.id));
  return (
    ids.size > 0 &&
    ids.size === r.members.length &&
    (r.leader === null || ids.has(r.leader)) &&
    r.members.every(
      (m) =>
        [m.id, m.name, m.role, m.model, m.prompt].every((s) => s.trim() !== "") &&
        ready.has(m.instance) &&
        Number.isInteger(m.level) &&
        m.level >= 0 &&
        m.level <= 4,
    )
  );
}
