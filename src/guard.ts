// Guardrails applied to every model-calling tool before anything leaves the
// Worker: a size cap and the confidentiality tripwire.
//
// Nothing here returns or logs input text. A refusal names the rule and, for
// the cap, sizes; for the tripwire, which input matched, the entry's number in
// the denylist, and where and how long the match is. Never the content and
// never the denylist term that matched.

/** A refusal that is safe to show to the caller. */
export class GuardError extends Error {
  override readonly name = "GuardError";
  readonly code: "input_too_large" | "denylist_match";

  constructor(code: "input_too_large" | "denylist_match", message: string) {
    super(message);
    this.code = code;
  }
}

function escapeRegExp(text: string): string {
  return text.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

/**
 * Builds one matcher per denylist term. A term matches case-insensitively and
 * only as a whole word or phrase; inside a phrase, any run of whitespace
 * matches any other.
 */
export function compileDenylist(terms: readonly string[]): RegExp[] {
  return terms
    .map((term) => term.trim())
    .filter((term) => term !== "")
    .map((term) => {
      const body = term.split(/\s+/).map(escapeRegExp).join("\\s+");
      return new RegExp(`(?<![\\p{L}\\p{N}])${body}(?![\\p{L}\\p{N}])`, "iu");
    });
}

/** Total length, in characters, of every text input that is present. */
export function totalChars(texts: readonly (string | undefined)[]): number {
  let total = 0;
  for (const text of texts) {
    total += text?.length ?? 0;
  }
  return total;
}

/** Below this many characters a denylist entry is likely to match ordinary words. */
export const SHORT_TERM_CHARS = 4;

/** The 1-based numbers of the denylist entries shorter than SHORT_TERM_CHARS. Numbers only, never the terms. */
export function shortDenylistEntries(terms: readonly string[]): number[] {
  return terms.flatMap((term, index) => (term.trim().length < SHORT_TERM_CHARS ? [index + 1] : []));
}

export interface GuardOptions {
  readonly maxInputChars: number;
  readonly denylist: readonly string[];
  /** True only when the user has said in the conversation that the material is not confidential. */
  readonly confirmNonConfidential: boolean;
}

/** Where the tripwire fired: enough for the user to find the word in their own text, never the term itself. */
export interface DenylistHit {
  /** The name of the input, as the tool calls it: question, context, material... */
  readonly input: string;
  /** The entry's 1-based number in the deployer's denylist. */
  readonly entry: number;
  /** Where the match starts in that input, counted from 1, in characters. */
  readonly position: number;
  readonly length: number;
  /** How many denylist entries matched anywhere in the inputs. */
  readonly entriesMatched: number;
}

/**
 * Finds the first denylist match across the named inputs, in the order given,
 * and counts how many entries matched in all. Null when nothing matched.
 */
export function findDenylistHit(
  texts: Readonly<Record<string, string | undefined>>,
  terms: readonly string[],
): DenylistHit | null {
  // Entries keep their numbers as the deployer wrote them, blank ones included.
  const matchers = terms.map((term) => (term.trim() === "" ? null : (compileDenylist([term])[0] ?? null)));
  let first: Omit<DenylistHit, "entriesMatched"> | null = null;
  const matched = new Set<number>();
  for (const [input, text] of Object.entries(texts)) {
    if (text === undefined) {
      continue;
    }
    let earliest: Omit<DenylistHit, "entriesMatched"> | null = null;
    for (const [index, matcher] of matchers.entries()) {
      const found = matcher?.exec(text);
      if (found === null || found === undefined) {
        continue;
      }
      matched.add(index);
      if (earliest === null || found.index + 1 < earliest.position) {
        earliest = { input, entry: index + 1, position: found.index + 1, length: found[0].length };
      }
    }
    first ??= earliest;
  }
  return first === null ? null : { ...first, entriesMatched: matched.size };
}

/** The refusal's text. It names the input, the entry's number, where and how long: never the term. */
export function denylistMessage(hit: DenylistHit): string {
  const others = hit.entriesMatched - 1;
  return (
    `The ${hit.input} matches entry ${hit.entry} of this server's confidentiality denylist ` +
    `(at character ${hit.position}, ${hit.length} characters long` +
    (others > 0 ? `; ${others} other ${others === 1 ? "entry matches" : "entries match"} too` : "") +
    "), so nothing was sent. Ask the user whether this material may go to outside model providers. Set " +
    "confirm_non_confidential to true only if the user says so in this conversation."
  );
}

/**
 * Throws a GuardError if the inputs are too large, or if any of them matches
 * a denylist term and the call has not confirmed the material is not
 * confidential. The tripwire guards against carelessness; it is not protection.
 */
export function enforceGuards(
  texts: Readonly<Record<string, string | undefined>>,
  options: GuardOptions,
): void {
  const total = totalChars(Object.values(texts));
  if (total > options.maxInputChars) {
    throw new GuardError(
      "input_too_large",
      `The inputs total ${total} characters; the limit is ${options.maxInputChars}. Shorten the material and try again.`,
    );
  }
  if (options.confirmNonConfidential) {
    return;
  }
  const hit = findDenylistHit(texts, options.denylist);
  if (hit !== null) {
    throw new GuardError("denylist_match", denylistMessage(hit));
  }
}
