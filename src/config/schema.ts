// Schema for the USER_CONFIG secret: one JSON object holding everything a
// deployment can change. It is validated when the Worker starts handling a
// request and by `scripts/config.ts` before upload.
//
// Fail closed: an unknown key, a wrong type or malformed JSON is an error, and
// the Worker refuses to serve. A missing or empty value means "all defaults",
// which includes an empty sign-in allowlist that refuses everyone.

import { z } from "zod";
import { vendorOf } from "../openrouter/policy.ts";
import {
  DEFAULT_CAPS,
  DEFAULT_EFFORTS,
  DEFAULT_JOBS,
  DEFAULT_MODELS,
  DEFAULT_PERSONA,
  DEFAULT_STATS_THRESHOLDS,
  DEFAULT_TIME,
  DEFAULT_WEB,
} from "./defaults.ts";

const modelId = z
  .string()
  .regex(/^[a-z0-9][a-z0-9._-]*\/[a-z0-9][a-z0-9._:-]*$/i, "must look like vendor/model");
// The main server's tools exist to give a view from outside Claude's lab, so
// none of its models may be Anthropic's. The pull-request reviewer
// (pr-review/) has its own configuration.
const outsideModelId = modelId.refine(
  (id) => vendorOf(id) !== "anthropic",
  "must come from a lab other than Anthropic: an Anthropic model is for the pull-request reviewer only",
);
const lensName = z.string().regex(/^[a-z][a-z0-9_]{0,39}$/, "lower-case letters, digits and underscores");
const share = z.number().min(0).max(1);
const effort = z.enum(["low", "medium", "high", "xhigh"]);

export const userConfigSchema = z.strictObject({
  allowed_github_ids: z.array(z.number().int().positive()).max(100).default([]),
  denylist: z.array(z.string().trim().min(1).max(200)).max(500).default([]),
  persona: z.string().trim().min(1).max(200).default(DEFAULT_PERSONA),
  lenses: z.record(lensName, z.string().trim().min(1).max(2000)).default({}),
  // Which OpenRouter host serves every call. There is no fallback between
  // regions: with "eu", a model that is not served there fails closed.
  region: z.enum(["global", "eu"]).default("global"),
  models: z
    .strictObject({
      second: outsideModelId.default(DEFAULT_MODELS.second),
      chairman: outsideModelId.default(DEFAULT_MODELS.chairman),
      chairman_fallback: outsideModelId.default(DEFAULT_MODELS.chairman_fallback),
    })
    .default({ ...DEFAULT_MODELS }),
  caps: z
    .strictObject({
      max_input_chars: z.number().int().min(1).max(1_000_000).default(DEFAULT_CAPS.max_input_chars),
      max_output_tokens: z.number().int().min(256).max(200_000).default(DEFAULT_CAPS.max_output_tokens),
    })
    .default({ ...DEFAULT_CAPS }),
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

/** Raised when USER_CONFIG cannot be used. The message never contains configured values. */
export class ConfigError extends Error {
  override readonly name = "ConfigError";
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
