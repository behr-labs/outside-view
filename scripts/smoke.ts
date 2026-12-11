// Live check against the model provider, run by the deployer.
//
// It calls the provider with fixed, harmless test material through the same
// code the Worker uses, once per tool, and records metadata only: model,
// version, provider, endpoint, retention class, whether the pinned
// zero-retention routing was accepted, how structured output was obtained,
// token counts, cost and latency. Never a question or an answer.
//
// It exits non-zero if any call fails, including when a model is served by a
// provider other than the one it is pinned to.
//
// The API key comes from the OPENROUTER_API_KEY environment variable if set,
// otherwise from the reference in secrets.json in the private folder. It lives only in
// this process's memory.

import { existsSync, readFileSync } from "node:fs";
import { parseUserConfig } from "../src/config/schema.ts";
import { ModelCallError, type ModelCallResult } from "../src/openrouter/client.ts";
import { policyFor } from "../src/openrouter/policy.ts";
import { CLAUDE_SOURCE, runChairman } from "../src/tools/chairman.ts";
import { runChallenge } from "../src/tools/challenge.ts";
import { runFullReview } from "../src/tools/full-review.ts";
import { runIndependentView } from "../src/tools/independent-view.ts";
import type { ToolContext } from "../src/tools/shared.ts";
import { CONFIG_FILE } from "./lib/private-files.ts";
import { loadReferences, REFERENCES_FILE, readReference } from "./lib/references.ts";
import { fail, writeResult } from "./lib/run.ts";

// Fixed, invented test material. Nothing here is anyone's real question.
const QUESTION =
  "A small bakery is choosing between buying one large oven or two smaller ones. " +
  "What are the main trade-offs, and which would you choose?";
const ANSWER_ONE =
  "Buy one large oven. It costs less per loaf to run, takes less floor space, and a single " +
  "service contract is simpler. The risk of a breakdown is small with regular maintenance.";
const ANSWER_TWO =
  "Buy two smaller ovens. If one fails the bakery keeps trading, different products can bake at " +
  "different temperatures at once, and one oven can be switched off on quiet days.";

function apiKey(): string {
  const fromEnv = process.env.OPENROUTER_API_KEY;
  if (fromEnv !== undefined && fromEnv !== "") {
    return fromEnv;
  }
  const reference = loadReferences().OPENROUTER_API_KEY;
  if (reference === undefined) {
    fail(`smoke: set OPENROUTER_API_KEY, or add a reference for it to ${REFERENCES_FILE}.`);
  }
  return readReference("OPENROUTER_API_KEY", reference);
}

interface PolicyListing {
  readonly listed: boolean;
  readonly safety_retention: boolean | null;
}

/** Looks up what OpenRouter's public zero-retention list says about each pinned endpoint. */
async function retentionListings(
  models: readonly string[],
  region: "global" | "eu",
): Promise<Record<string, PolicyListing | { error: string }>> {
  const host = region === "eu" ? "https://eu.openrouter.ai" : "https://openrouter.ai";
  const out: Record<string, PolicyListing | { error: string }> = {};
  let entries: unknown[] = [];
  try {
    const response = await fetch(`${host}/api/v1/endpoints/zdr`, { signal: AbortSignal.timeout(30_000) });
    const payload: unknown = await response.json();
    if (typeof payload === "object" && payload !== null && "data" in payload && Array.isArray(payload.data)) {
      entries = payload.data;
    } else {
      throw new Error("unexpected shape");
    }
  } catch {
    for (const model of models) {
      out[model] = { error: "could not read the public zero-retention list" };
    }
    return out;
  }
  for (const model of models) {
    const tag = policyFor(model, region)?.providerTag;
    const match = entries.find((entry) => {
      if (typeof entry !== "object" || entry === null) {
        return false;
      }
      const record = entry as Record<string, unknown>;
      return (
        record.tag === tag &&
        typeof record.model_id === "string" &&
        record.model_id.toLowerCase().startsWith(model.toLowerCase())
      );
    }) as Record<string, unknown> | undefined;
    out[model] = {
      listed: match !== undefined,
      safety_retention: typeof match?.safety_retention === "boolean" ? match.safety_retention : null,
    };
  }
  return out;
}

/** A reply that reached us but held nothing usable. Counted as a failed check. */
class UnusableReply extends Error {}

/** The metadata of one model call. No content fields. Throws if the reply was unusable. */
function describeCall(result: ModelCallResult<unknown>): Record<string, unknown> {
  if (result.response === null) {
    throw new UnusableReply(result.empty_answer ? "empty_answer" : "parse_failed");
  }
  const policy = policyFor(result.model, result.endpoint);
  return {
    model: result.model,
    model_version_served: result.model_version_served,
    provider_served: result.provider_served,
    pinned_provider_tag: policy?.providerTag ?? null,
    retention: result.retention,
    endpoint: result.endpoint,
    effort: result.effort,
    // The call succeeded with the pin, no fallbacks and zero-retention routing required.
    pinned_routing_accepted: true,
    structured_output: result.structured_output,
    attempts: result.attempts,
    parse_failed: result.parse_failed,
    empty_answer: result.empty_answer,
    usage: result.usage,
    latency_ms: result.latency_ms,
    fits_deployed_budget: result.latency_ms <= config.time.budget_ms,
  };
}

const config = parseUserConfig(existsSync(CONFIG_FILE) ? readFileSync(CONFIG_FILE, "utf8") : undefined);
// The denylist is not needed for fixed test material. The time budget is the
// longest allowed, not the deployed one: this run measures how long each model
// takes, and a call cut short at the budget would hide that. Each check says
// whether it would have fitted the deployed budget.
const SMOKE_TIME = { budget_ms: 225_000, max_budget_ms: 225_000, chairman_reserve_ms: 70_000 };
const context: ToolContext = {
  config: { ...config, denylist: [], time: SMOKE_TIME },
  apiKey: apiKey(),
  fetch,
};
const checks: Record<string, unknown>[] = [];
let failures = 0;

async function check(name: string, work: () => Promise<Record<string, unknown>>): Promise<void> {
  const started = Date.now();
  try {
    checks.push({ check: name, ok: true, ...(await work()) });
  } catch (error) {
    failures += 1;
    const known = error instanceof ModelCallError;
    checks.push({
      check: name,
      ok: false,
      error_code: known ? error.code : error instanceof UnusableReply ? error.message : "unexpected_error",
      upstream_status: known ? (error.status ?? null) : null,
      // A short runtime code such as ECONNRESET, for connection failures. Never content.
      cause_code: known ? (error.causeCode ?? null) : null,
      latency_ms: Date.now() - started,
    });
  }
  console.log(`smoke: ${name} ${checks.at(-1)?.ok === true ? "ok" : "FAILED"}`);
}

await check("independent_view medium", async () =>
  describeCall(await runIndependentView({ question: QUESTION, effort: "medium" }, context)),
);
await check("independent_view high", async () =>
  describeCall(await runIndependentView({ question: QUESTION, effort: "high" }, context)),
);
await check("challenge high", async () =>
  describeCall(
    await runChallenge({ material: ANSWER_ONE, author: "user", question: QUESTION, effort: "high" }, context),
  ),
);
await check("chairman medium", async () =>
  describeCall(
    await runChairman(
      {
        question: QUESTION,
        answers: [
          { source_model: CLAUDE_SOURCE, text: ANSWER_ONE },
          { source_model: config.models.second, text: ANSWER_TWO },
        ],
        effort: "medium",
      },
      context,
    ),
  ),
);
await check("chairman high", async () =>
  describeCall(
    await runChairman(
      {
        question: QUESTION,
        answers: [
          { source_model: CLAUDE_SOURCE, text: ANSWER_ONE },
          { source_model: config.models.second, text: ANSWER_TWO },
        ],
        effort: "high",
      },
      context,
    ),
  ),
);
// The fallback chairman is checked on its own, so it is known to work before it is needed.
await check("chairman fallback model", async () =>
  describeCall(
    await runChairman(
      {
        question: QUESTION,
        model: config.models.chairman_fallback,
        answers: [
          { source_model: CLAUDE_SOURCE, text: ANSWER_ONE },
          { source_model: config.models.second, text: ANSWER_TWO },
        ],
      },
      context,
    ),
  ),
);
await check("full_review high", async () => {
  const review = await runFullReview(
    { question: QUESTION, claude_answer: ANSWER_ONE, effort: "high" },
    context,
  );
  if (review.chairman === null) {
    throw new UnusableReply(review.chairman_error ?? review.degraded_reason ?? "degraded");
  }
  return {
    total_latency_ms: review.total_latency_ms,
    total_cost_usd: review.total_cost_usd,
    second_opinion: describeCall(review.second_opinion),
    chairman: describeCall(review.chairman),
  };
});

// Web search: one search and one answer. It fails if the search returns no
// source, which is how a withdrawn or changed search route shows. Counts only:
// no address, title or finding is printed or written.
const WEB_QUESTION =
  "What is the latest long-term-support release of Node.js, and when does its support end?";
await check("independent_view web", async () => {
  if (config.region !== "global") {
    return { skipped: "web search runs only on the global host" };
  }
  const view = await runIndependentView({ question: WEB_QUESTION, web: true }, context);
  const web = view.web;
  if (web === undefined || web.sources.length === 0) {
    throw new UnusableReply("web_no_sources");
  }
  return {
    ...describeCall(view),
    web_engine: web.engine,
    web_sources: web.sources.length,
    web_findings: web.findings.length,
    web_claims: web.web_claims.length,
    web_unmatched: web.unmatched_citations,
    search_step_provider_served: web.search_step.provider_served,
    search_step_latency_ms: web.search_step.latency_ms,
    search_step_cost_usd: web.search_step.usage.cost_usd,
  };
});

const path = writeResult("smoke.json", {
  generated_at: new Date().toISOString(),
  tools_covered: ["independent_view", "challenge", "chairman", "full_review"],
  region: config.region,
  public_retention_listing: await retentionListings(Object.values(config.models), config.region),
  checks,
});

console.log(`smoke: ${checks.length - failures} of ${checks.length} checks passed. Wrote ${path}`);
if (failures > 0) {
  process.exitCode = 1;
}
