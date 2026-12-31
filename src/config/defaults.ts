// Built-in defaults. Every value here can be overridden through the
// USER_CONFIG secret (see schema.ts and the settings table in README.md).

export const DEFAULT_PERSONA = "a senior decision-maker";

/**
 * OpenRouter model IDs. Together these three form the model allowlist.
 *
 * The chairman is a "latest" alias: OpenRouter resolves it to the newest GPT
 * Astra that the pinned provider serves under the retention policy, so a new
 * release is picked up without a change here. Each result, and the call log,
 * names the version that answered. The fallback stays a fixed version, so it
 * still works if a new release behind the alias does not.
 */
export const DEFAULT_MODELS = {
  second: "google/gemini-4-neon",
  chairman: "~openai/gpt-astra-latest",
  chairman_fallback: "openai/gpt-6.2-sol",
} as const;

export const DEFAULT_CAPS = {
  /** Total characters accepted across all text inputs of one tool call. */
  max_input_chars: 100_000,
  /** Output token budget for one model call, reasoning included. */
  max_output_tokens: 32_000,
  /** Calls to the model-calling tools one account may make in an hour, direct and background together. */
  max_calls_per_hour: 120,
} as const;

/** The call log. */
export const DEFAULT_LOG = {
  /** How long a call's rows are kept. */
  keep_days: 365,
} as const;

/** When the stats tool starts to warn, and at what shares. */
export const DEFAULT_STATS_THRESHOLDS = {
  min_calls: 30,
  no_disagreement_share: 0.6,
  challenge_agree_share: 0.6,
  changed_answer_share: 0.1,
  chairman_same_side_share: 0.85,
} as const;

/**
 * Time limits. Some clients give one tool call 60 seconds and then give up,
 * so by default every tool returns within 50.
 */
export const DEFAULT_TIME = {
  /** Wall-clock limit for one tool call, every model call and retry included. */
  budget_ms: 50_000,
  /** The most a caller may ask for with `time_budget_s` on one call. */
  max_budget_ms: 225_000,
  /** full_review starts the chairman only when at least this much of the budget is left. */
  chairman_reserve_ms: 40_000,
} as const;

/**
 * Reasoning effort when the caller names none. The second model at "medium"
 * spent about four fifths of its output on reasoning and ran out of the 50
 * second budget on 16 of 23 calls in live use (6 and 7 December 2026), so it
 * defaults to "low". The chairman finished a "medium" call in about 25
 * seconds and stays there.
 */
export const DEFAULT_EFFORTS = {
  second: "low",
  chairman: "medium",
} as const;

/**
 * Background jobs: a call made with `background: true` returns a ticket at
 * once and its model calls run in a Durable Object, so no client has to wait
 * for them. See src/jobs/job.ts.
 */
export const DEFAULT_JOBS = {
  /** Wall-clock limit for one job, every model call and retry included. The platform allows 15 minutes. */
  budget_ms: 600_000,
  /** How long one get_review call waits for a result before it answers "running". Under the shortest client timeout. */
  wait_ms: 45_000,
  /** How long a finished result waits to be collected before it is deleted. */
  result_ttl_ms: 300_000,
  /** How many jobs one caller may have running at once. */
  max_running: 3,
} as const;

/**
 * Web search, used only when a call asks for it with `web: true`. One search
 * through OpenRouter's Exa engine; the query and results pass through Exa,
 * which keeps them under its own terms, outside zero data retention.
 */
export const DEFAULT_WEB = {
  /** False refuses every call that asks for web search. */
  enabled: true,
  /** Search results put before the model. Exa charges the same up to 10. */
  max_results: 5,
} as const;
