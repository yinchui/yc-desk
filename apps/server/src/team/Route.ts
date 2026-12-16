export type Route = {
  readonly members: ReadonlyArray<string>;
  readonly to: ReadonlyArray<string>;
  readonly leader: string | null;
  readonly auto: boolean;
  readonly picks: ReadonlyArray<string>;
};

/**
 * Resolves one send to recipient ids: explicit `to` wins, otherwise a manual
 * send has no recipient, otherwise the leader, otherwise the model's picks.
 * Any invalid id or an empty result returns null (wait for the user to name a
 * recipient); never degrade to a broadcast.
 */
export function route(x: Route): string[] | null {
  const ids = x.to.length ? x.to : !x.auto ? [] : x.leader ? [x.leader] : x.picks;
  return ids.length && ids.every((id) => x.members.includes(id)) ? [...new Set(ids)] : null;
}

/**
 * Expands the structured `@all` marker to the current member snapshot; every
 * other id passes through. Literal `@` in a message body never reaches this.
 */
export function expandAll(to: ReadonlyArray<string>, members: ReadonlyArray<string>): string[] {
  return to.flatMap((id) => (id === "@all" ? [...members] : [id]));
}
