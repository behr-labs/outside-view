// Web search: the search step of a call made with `web: true`.
//
// Two model calls, so that no single model both reads strangers' pages and
// writes the answer. The search step sends only the question, with
// OpenRouter's web plugin on: Exa searches, the results go into the prompt,
// and the model returns findings, each with the address of its source. A
// finding is kept only when its address is one the search actually returned.
// The answering step then sees the question, the caller's context and those
// findings, and never the pages themselves.
//
// What this protects and what it does not. The answering model has no tools
// and a fixed output shape, so a planted page cannot make anything be called,
// fetched or sent. A planted page can still put a false finding in front of
// it: the result is marked as web-sourced, every web-based claim carries its
// source, and the caller is told to weigh them as third-party data.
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

/** Most findings passed on to the answering model, and the longest one. */
export const MAX_FINDINGS = 12;
const MAX_FINDING_CHARS = 600;

/** What a search step yields: the findings to answer with, and how it went. */
export interface WebEvidence {
  readonly findings: readonly WebFinding[];
  readonly sources: readonly WebSource[];
  /** Findings dropped because their address was not one the search returned. */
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
  /** Findings and claims dropped because they named a source the search did not return. */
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

/** The address as the search returned it, or null when the search returned no such source. */
export function matchSource(raw: string, sources: readonly WebSource[]): string | null {
  const url = sourceUrl(raw);
  return url !== null && sources.some((source) => source.url === url) ? url : null;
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
  const kept: WebFinding[] = [];
  let dropped = 0;
  for (const finding of result.response?.findings ?? []) {
    const url = matchSource(finding.source_url, sources);
    const fact = cleanWebText(finding.fact, MAX_FINDING_CHARS);
    if (url === null || fact === "") {
      dropped += 1;
    } else if (kept.length < MAX_FINDINGS) {
      kept.push({ fact, source_url: url });
    }
  }
  const { response: _response, raw_text: _raw, web_sources: _sources, ...step } = result;
  return { findings: kept, sources, dropped, step };
}

/** The web part of a result, with the answer's web claims filtered to the sources the search returned. */
export function webReport(
  evidence: WebEvidence,
  claims: readonly { readonly claim: string; readonly source_url: string }[],
): WebReport {
  const kept: { claim: string; source_url: string }[] = [];
  let dropped = evidence.dropped;
  for (const claim of claims) {
    const url = matchSource(claim.source_url, evidence.sources);
    if (url === null) {
      dropped += 1;
    } else {
      kept.push({ claim: claim.claim, source_url: url });
    }
  }
  return {
    engine: WEB_ENGINE,
    search_retention: "third_party",
    sources: evidence.sources.map(({ url, title }) => ({ url, title })),
    findings: evidence.findings,
    web_claims: kept,
    unmatched_citations: dropped,
    search_step: evidence.step,
  };
}
