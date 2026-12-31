// Schemas for the two JSON secrets: ACCESS_CONFIG, who may sign in, and
// USER_CONFIG, everything else a deployment can change. Each is validated when
// the Worker starts handling a request and by its script (`scripts/access.ts`,
// `scripts/config.ts`) before upload.
//
// Fail closed: an unknown key, a wrong type or malformed JSON is an error, and
// the Worker refuses to serve. A missing or empty USER_CONFIG means "all
// defaults". ACCESS_CONFIG has no default: without it nobody is served.

import { z } from "zod";
import {
  DEFAULT_CAPS,
  DEFAULT_EFFORTS,
  DEFAULT_JOBS,
  DEFAULT_LOG,
  DEFAULT_MODELS,
  DEFAULT_PERSONA,
  DEFAULT_STATS_THRESHOLDS,
  DEFAULT_TIME,
  DEFAULT_WEB,
} from "./defaults.ts";

// A model ID, or an OpenRouter alias for the newest model of a family: "~vendor/family-latest".
const modelId = z
  .string()
  .regex(
    /^(?:[a-z0-9][a-z0-9._-]*\/[a-z0-9][a-z0-9._:-]*|~[a-z0-9][a-z0-9._-]*\/[a-z0-9][a-z0-9._-]*-latest)$/i,
    "must look like vendor/model or ~vendor/family-latest",
  );
const lensName = z.string().regex(/^[a-z][a-z0-9_]{0,39}$/, "lower-case letters, digits and underscores");
const share = z.number().min(0).max(1);
const effort = z.enum(["low", "medium", "high", "xhigh"]);

export const userConfigSchema = z.strictObject({
  // Accepted and ignored: the allowlist of versions that signed people in with
  // GitHub. A configuration written for one stays valid. Who may sign in is in
  // ACCESS_CONFIG.
  allowed_github_ids: z.array(z.number().int().positive()).max(100).optional(),
  denylist: z.array(z.string().trim().min(1).max(200)).max(500).default([]),
  persona: z.string().trim().min(1).max(200).default(DEFAULT_PERSONA),
  lenses: z.record(lensName, z.string().trim().min(1).max(2000)).default({}),
  // Which OpenRouter host serves every call. There is no fallback between
  // regions: with "eu", a model that is not served there fails closed.
  region: z.enum(["global", "eu"]).default("global"),
  models: z
    .strictObject({
      second: modelId.default(DEFAULT_MODELS.second),
      chairman: modelId.default(DEFAULT_MODELS.chairman),
      chairman_fallback: modelId.default(DEFAULT_MODELS.chairman_fallback),
    })
    .default({ ...DEFAULT_MODELS }),
  caps: z
    .strictObject({
      max_input_chars: z.number().int().min(1).max(1_000_000).default(DEFAULT_CAPS.max_input_chars),
      max_output_tokens: z.number().int().min(256).max(200_000).default(DEFAULT_CAPS.max_output_tokens),
      max_calls_per_hour: z.number().int().min(1).max(10_000).default(DEFAULT_CAPS.max_calls_per_hour),
    })
    .default({ ...DEFAULT_CAPS }),
  // Rows of calls older than this are deleted. The least is a month, the period `stats` covers unless asked.
  log: z
    .strictObject({
      keep_days: z.number().int().min(30).max(3650).default(DEFAULT_LOG.keep_days),
    })
    .default({ ...DEFAULT_LOG }),
  // How long one tool call may take. Set `budget_ms` a few seconds under the
  // tool timeout of the client with the shortest one.
  time: z
    .strictObject({
      budget_ms: z.number().int().min(1_000).max(225_000).default(DEFAULT_TIME.budget_ms),
      // A caller can ask for another budget on one call. This is the most it
      // gets. Set it to `budget_ms` to stop callers asking for longer.
      max_budget_ms: z.number().int().min(1_000).max(225_000).default(DEFAULT_TIME.max_budget_ms),
      chairman_reserve_ms: z.number().int().min(0).max(225_000).default(DEFAULT_TIME.chairman_reserve_ms),
    })
    .default({ ...DEFAULT_TIME }),
  effort: z
    .strictObject({
      second: effort.default(DEFAULT_EFFORTS.second),
      chairman: effort.default(DEFAULT_EFFORTS.chairman),
    })
    .default({ ...DEFAULT_EFFORTS }),
  // Background jobs. `budget_ms` stays under the 15 minutes the platform gives
  // a Durable Object alarm, and `wait_ms` under the shortest client timeout.
  // Measured on the free plan in December 2026: an alarm that held one outside
  // call open for 12 minutes finished with its memory intact; one that held a
  // 16-minute call was stopped at 15 minutes and run again with its memory
  // gone, which a job reports as `job_lost`. The ceiling here leaves two
  // minutes for a job to seal its result and write its log.
  jobs: z
    .strictObject({
      budget_ms: z.number().int().min(10_000).max(780_000).default(DEFAULT_JOBS.budget_ms),
      wait_ms: z.number().int().min(0).max(50_000).default(DEFAULT_JOBS.wait_ms),
      result_ttl_ms: z.number().int().min(10_000).max(900_000).default(DEFAULT_JOBS.result_ttl_ms),
      max_running: z.number().int().min(1).max(10).default(DEFAULT_JOBS.max_running),
    })
    .default({ ...DEFAULT_JOBS }),
  // Web search for the second model, opt-in per call. `enabled: false` turns it
  // off for this deployment without a code change.
  web: z
    .strictObject({
      enabled: z.boolean().default(DEFAULT_WEB.enabled),
      max_results: z.number().int().min(1).max(10).default(DEFAULT_WEB.max_results),
    })
    .default({ ...DEFAULT_WEB }),
  stats: z
    .strictObject({
      min_calls: z.number().int().min(1).default(DEFAULT_STATS_THRESHOLDS.min_calls),
      no_disagreement_share: share.default(DEFAULT_STATS_THRESHOLDS.no_disagreement_share),
      challenge_agree_share: share.default(DEFAULT_STATS_THRESHOLDS.challenge_agree_share),
      changed_answer_share: share.default(DEFAULT_STATS_THRESHOLDS.changed_answer_share),
      chairman_same_side_share: share.default(DEFAULT_STATS_THRESHOLDS.chairman_same_side_share),
    })
    .default({ ...DEFAULT_STATS_THRESHOLDS }),
});

export type UserConfig = z.infer<typeof userConfigSchema>;

const accessConfigSchema = z.strictObject({
  // The Access application's audience tag. It is not a secret; it says which
  // application a request must have come through.
  aud: z.string().regex(/^[0-9a-f]{64}$/),
  // Whole addresses in plain ASCII, compared in lower case. No wildcards and no domains.
  allowed_emails: z
    .array(
      z
        .string()
        .regex(/^(?=[\x21-\x7e]+$)[^@*]+@[^@*]+$/)
        .toLowerCase(),
    )
    .min(1)
    .max(100),
});

export type AccessConfig = z.infer<typeof accessConfigSchema>;

/** Raised when a JSON secret cannot be used. The message never contains configured values. */
export class ConfigError extends Error {
  override readonly name = "ConfigError";
}

/** Parses the raw ACCESS_CONFIG value. There is no default: a missing value is an error. */
export function parseAccessConfig(raw: string | undefined): AccessConfig {
  if (raw === undefined || raw.trim() === "") {
    throw new ConfigError("ACCESS_CONFIG is not set");
  }
  let input: unknown;
  try {
    input = JSON.parse(raw);
  } catch {
    throw new ConfigError("ACCESS_CONFIG is not valid JSON");
  }
  const result = accessConfigSchema.safeParse(input);
  if (!result.success) {
    // Which field and what kind of fault, never a value: this holds addresses.
    const problems = result.error.issues.map((issue) => `${issue.path.join(".") || "(root)"}: ${issue.code}`);
    throw new ConfigError(`ACCESS_CONFIG is invalid: ${problems.join("; ")}`);
  }
  return result.data;
}

/**
 * Parses the raw USER_CONFIG value. Undefined or blank means all defaults.
 * Anything else must be valid JSON that satisfies the schema.
 */
export function parseUserConfig(raw: string | undefined): UserConfig {
  let input: unknown = {};
  if (raw !== undefined && raw.trim() !== "") {
    try {
      input = JSON.parse(raw);
    } catch {
      throw new ConfigError("USER_CONFIG is not valid JSON");
    }
  }
  const result = userConfigSchema.safeParse(input);
  if (!result.success) {
    // Paths and rule descriptions only. Values are deliberately left out: the
    // config can hold private terms.
    const problems = result.error.issues.map((issue) => {
      // Lens names are chosen by the deployer, so they count as values too.
      const safe = issue.path[0] === "lenses" ? issue.path.slice(0, 1) : issue.path;
      const path = safe.length > 0 ? safe.join(".") : "(root)";
      return `${path}: ${issue.code}`;
    });
    throw new ConfigError(`USER_CONFIG is invalid: ${problems.join("; ")}`);
  }
  return result.data;
}
