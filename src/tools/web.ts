// Web search: the search step of a call made with `web: true`.
//
// Two model calls, so that no single model both reads strangers' pages and
// writes the answer. The search step sends only the question, with
// OpenRouter's web plugin on: Exa searches, the results go into the prompt,
// and the model returns findings, each with the address of its source and the
// words of that source it rests on. A finding is kept only when the search
// returned that address and those words are in what it returned for it. The
// quote is then dropped: it says where a finding came from, not that it is right.
// The answering step then sees the question, the caller's context and those
// findings, and never the pages themselves.
//
// What this protects and what it does not. The answering model has no tools
// and a fixed output shape, so a planted page cannot make anything be called,
// fetched or sent. A planted page can still put a false finding in front of
// it: the result is marked as web-sourced, every web-based claim names a
// finding and carries that finding's source, and the caller is told to weigh
// them as third-party data. All text written after a search passes through
// `linkedReply`, which leaves no address in it but those the search returned.
//
// Security invariant: nothing here logs. A source's address and title come
// from a stranger's page and travel only in the result.

import { type WebFinding, webSearchOutput, webSearchPrompt } from "../config/prompts.ts";
import {
  callModel,
  cleanWebText,
  ModelCallError,
  type ModelCallResult,
  sourceUrl,
  WEB_ENGINE,
  type WebSource,
} from "../openrouter/client.ts";
import { modelDeps, type ToolContext, ToolInputError } from "./shared.ts";
import { type CallTracker, runStage } from "./stages.ts";
import { linkedReply, linkedText } from "./web-text.ts";

/** Most findings passed on to the answering model, and the longest one. */
export const MAX_FINDINGS = 12;
const MAX_FINDING_CHARS = 600;
/** Fewest letters and digits in a quote. A shorter one could sit in any page. */
const MIN_QUOTE_CHARS = 12;

/** What a search step yields: the findings to answer with, and how it went. */
export interface WebEvidence {
  readonly findings: readonly WebFinding[];
  readonly sources: readonly WebSource[];
  /** Findings dropped because the search returned no such source or no such words in it, and addresses taken out. */
  readonly dropped: number;
  /** The search step's model call, for provenance. Its response is not passed on. */
  readonly step: Omit<ModelCallResult<unknown>, "response" | "raw_text" | "web_sources">;
}

/** What a result built with web search says about it. Addresses and titles only: no excerpts. */
export interface WebReport {
  readonly engine: typeof WEB_ENGINE;
  /** The search query and results pass through the search provider under its own retention, outside ZDR. */
  readonly search_retention: "third_party";
  readonly sources: readonly { readonly url: string; readonly title: string }[];
  /** Findings from the search that the answering model was given. */
  readonly findings: readonly WebFinding[];
  /** Claims of the answer that rest on a finding, each with a source the search returned. */
  readonly web_claims: readonly { readonly claim: string; readonly source_url: string }[];
  /** Findings and claims dropped because they could not be tied to a source, and addresses taken out of text. */
  readonly unmatched_citations: number;
  /** The search step's model call. */
  readonly search_step: WebEvidence["step"];
}

/** Refuses `web: true` where it cannot run, before anything is sent anywhere. */
export function assertWebAllowed(context: ToolContext): void {
  if (!context.config.web.enabled) {
    throw new ToolInputError("Web search is switched off on this server. Make the call without `web`.");
  }
  if (context.config.region !== "global") {
    throw new ModelCallError(
      "web_unavailable",
      "Web search is not available on this server's region. Make the call without `web`.",
    );
  }
}

/** The source with this address, or null when the search returned no such source. */
export function matchSource(raw: string, sources: readonly WebSource[]): WebSource | null {
  const url = sourceUrl(raw);
  return sources.find((source) => source.url === url) ?? null;
}

/** Letters and digits alone, in one case: a quote may differ in its marks, spacing and emphasis. */
function wordsOf(text: string): string {
  return ` ${text
    .normalize("NFKC")
    .toLowerCase()
    .replace(/[^\p{L}\p{N}]+/gu, " ")
    .trim()} `;
}

/** Scripts that write no space between words, where a quote may start or end inside a run of letters. */
const NO_SPACES =
  "[\\p{Script=Han}\\p{Script=Hiragana}\\p{Script=Katakana}\\p{Script=Thai}\\p{Script=Lao}\\p{Script=Khmer}\\p{Script=Myanmar}]";
const OPEN_EDGES = new RegExp(`^ (?=${NO_SPACES})|(?<=${NO_SPACES}) $`, "gu");

/** True when the words of `quote` stand together, in order, in what the search returned for this source. */
export function quotedFrom(quote: string, source: WebSource): boolean {
  const kept = cleanWebText(quote, MAX_FINDING_CHARS);
  // A quote cut at the limit may end inside a word, which is then left out.
  const words = wordsOf(kept.length < MAX_FINDING_CHARS ? kept : kept.replace(/\s\S*$/u, "")).replace(
    OPEN_EDGES,
    "",
  );
  return words.replaceAll(" ", "").length >= MIN_QUOTE_CHARS && wordsOf(source.excerpt ?? "").includes(words);
}

/** Anything that lists the sources a search returned. */
interface Searched {
  readonly sources: readonly { readonly url: string }[];
}

/** The addresses a result built on this search may hold. */
function addressesOf(evidence: Searched): ReadonlySet<string> {
  return new Set(evidence.sources.map((source) => source.url));
}

/** Runs the search step as a stage of the call. The findings come back filtered to the sources returned. */
export async function runWebSearch(
  question: string,
  model: string,
  context: ToolContext,
  tracker: CallTracker,
  deadlineAt: number,
): Promise<WebEvidence> {
  assertWebAllowed(context);
  const result = await runStage(tracker, "second", model, () =>
    callModel(
      {
        model,
        // Extraction, not reasoning: the lowest effort keeps the step short.
        effort: "low",
        ...webSearchPrompt({ question }),
        output: webSearchOutput,
        outputName: "web_findings",
        web: { maxResults: context.config.web.max_results },
      },
      modelDeps(context, deadlineAt),
    ),
  );
  const sources = result.web_sources ?? [];
  const addresses = addressesOf({ sources });
  const kept: WebFinding[] = [];
  let dropped = 0;
  for (const finding of result.response?.findings ?? []) {
    const source = matchSource(finding.source_url, sources);
    const { text, removed } = linkedText(cleanWebText(finding.fact, MAX_FINDING_CHARS), addresses);
    const fact = text.trim();
    if (source === null || fact === "" || !quotedFrom(finding.quote, source)) {
      dropped += 1;
    } else if (kept.length < MAX_FINDINGS) {
      kept.push({ fact, source_url: source.url });
      dropped += removed;
    }
  }
  const { response: _response, raw_text: _raw, web_sources: _sources, ...step } = result;
  return { findings: kept, sources, dropped, step };
}

/** Text a model wrote after a search, with no address in it but those the search returned. */
export function linkedToSources<T>(evidence: Searched, reply: T): { reply: T; removed: number } {
  return linkedReply(reply, addressesOf(evidence));
}

/**
 * The web part of a result. Each claim gets the source of the finding it
 * names; one that names no finding is dropped. `removed` is how many addresses
 * were taken out of the rest of the answer.
 */
export function webReport(
  evidence: WebEvidence,
  claims: readonly { readonly claim: string; readonly finding: number }[],
  removed = 0,
): WebReport {
  const addresses = addressesOf(evidence);
  const kept: { claim: string; source_url: string }[] = [];
  let dropped = evidence.dropped + removed;
  for (const { claim, finding: number } of claims) {
    const finding = evidence.findings[number - 1];
    if (finding === undefined) {
      dropped += 1;
    } else {
      const { text, removed: inClaim } = linkedText(claim, addresses);
      kept.push({ claim: text, source_url: finding.source_url });
      dropped += inClaim;
    }
  }
  return {
    engine: WEB_ENGINE,
    search_retention: "third_party",
    sources: evidence.sources.map(({ url, title }) => ({ url, title: linkedText(title, addresses).text })),
    findings: evidence.findings,
    web_claims: kept,
    unmatched_citations: dropped,
    search_step: evidence.step,
  };
}
