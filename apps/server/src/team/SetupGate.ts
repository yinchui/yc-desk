export type Setup = "new" | "solo" | "team";
export type Choice = "confirm" | "skip" | "cancel";

export function gate(state: Setup, action: Choice, valid: boolean): Setup {
  if (action === "skip") return "solo";
  return action === "confirm" && valid ? "team" : state;
}
