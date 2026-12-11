// Built-in lenses. A lens is a short instruction placed ahead of the second
// model's system prompt. USER_CONFIG can replace the wording of any lens or
// add new ones by name.
//
// The same lenses appear in skill/SKILL.md, where the assistant takes the
// seat itself without a tool call. Keep the two lists in step.

export const DEFAULT_LENS = "neutral";

export const BUILT_IN_LENSES: Readonly<Record<string, string>> = {
  neutral: "Take the seat of an independent expert adviser with no stake in the outcome.",
  premortem:
    "Assume this decision was taken and has clearly failed 18 months from now. Explain the most likely reasons it failed.",
  cfo: "Take the seat of a chief financial officer. Judge this on capital allocation, cash, payback and the downside case.",
  regulator:
    "Take the seat of a regulator. Examine this for competition, licensing, data protection and political exposure.",
  competitor: "You run strategy at a rival organisation. How do you exploit this decision?",
  board_sceptic: "Ask the hardest question a sceptical non-executive director would ask, then answer it.",
};

/** Built-in lenses with the configured overrides and additions applied. */
export function resolveLenses(overrides: Readonly<Record<string, string>>): Record<string, string> {
  return { ...BUILT_IN_LENSES, ...overrides };
}
