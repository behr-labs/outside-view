// Pieces every model-calling tool shares.

import { z } from "zod";
import { DEFAULT_LENS, resolveLenses } from "../config/lenses.ts";
import type { UserConfig } from "../config/schema.ts";
import type { JobStore } from "../jobs/job.ts";
import { type ModelCallDeps, ModelCallError } from "../openrouter/client.ts";
import { type CallTracker, newTracker } from "./stages.ts";

/** A problem with the tool's arguments. The message is safe to show to the caller. */
export class ToolInputError extends Error {
  override readonly name = "ToolInputError";
}

export interface ToolContext {
  readonly config: UserConfig;
  readonly apiKey: string;
  readonly fetch: typeof fetch;
  /** The call log. Absent only where no database is bound. */
  readonly db?: D1Database;
  /** Who is calling, as an opaque ID. Used only to match a cancel message to its call. */
  readonly principal?: string;
  /** The commit this Worker was deployed from, for `stats` to report. */
  readonly commit?: string;
  /** Keeps the request alive until the promise settles, so a call's last log write survives a client that left. */
  readonly waitUntil?: (work: Promise<unknown>) => void;
  /** Where background jobs run. Absent where none is bound: then no call can be made in the background. */
  readonly jobs?: JobStore;
  /**
   * The most one model request may take, in place of the model client's own
   * limit. Set only inside a background job, where no client is waiting on the
   * request and the job's deadline is the limit that matters.
   */
  readonly callTimeoutMs?: number;
}

/** Input fields that several tools share, worded once. */
export const fields = {
  context: z
    .string()
    .optional()
    .describe(
      "Facts you relied on that the other model would not have. Facts only: no conclusions or recommendations. " +
        "Include only what the question needs. No personal details about the user or other people from memory " +
        "unless the user put them in this conversation and the question depends on them.",
    ),
  lens: z.string().optional().describe(`The seat the other model takes. Defaults to "${DEFAULT_LENS}".`),
  effort: z
    .enum(["low", "medium", "high", "xhigh"])
    .optional()
    .describe(
      "Reasoning effort. Leave it out to use the server's default, which is chosen to fit its time budget. " +
        "A higher effort takes longer, and a call that passes the time budget ends with a `timeout` error.",
    ),
  time_budget_s: z
    .number()
    .int()
    .min(5)
    .max(225)
    .optional()
    .describe(
      "How many seconds this one call may take, in place of the server's default. Leave it out unless the user has " +
        "said in this conversation how long this client waits for a tool call; then set it a few seconds under that. " +
        "Never guess: if it is longer than the client waits, the client gives up first, the result is lost and the " +
        "call is still paid for. The server caps it.",
    ),
  web: z
    .boolean()
    .optional()
    .describe(
      "Set to true to let the other model search the web first, when the question turns on recent or checkable facts. " +
        "Off by default. The question (not the context) is sent to a search provider, Exa, which keeps it under its own " +
        "terms, outside zero data retention: never on confidential material. Adds one model call and a search. " +
        "The result gains `web`: its sources, the findings drawn from them and the claims resting on them.",
    ),
  confirm_non_confidential: z
    .boolean()
    .optional()
    .describe(
      "Set to true only when the user has said in this conversation that the material may go to outside model providers. Never on your own judgement.",
    ),
};

/** The lens name to use and its text. Throws a ToolInputError for an unknown lens. */
export function pickLens(config: UserConfig, requested: string | undefined): { name: string; text: string } {
  const lenses = resolveLenses(config.lenses);
  const name = requested ?? DEFAULT_LENS;
  // Own properties only, so a name like "constructor" is simply unknown.
  const text = Object.hasOwn(lenses, name) ? lenses[name] : undefined;
  if (text === undefined) {
    throw new ToolInputError(`Unknown lens. Available lenses: ${Object.keys(lenses).sort().join(", ")}.`);
  }
  return { name, text };
}

/** Whether `model` is one this server may call. */
export function isAllowedModel(config: UserConfig, model: string): boolean {
  return Object.values(config.models).includes(model);
}

/**
 * Refuses a model that is not on the allowlist, before anything is logged or
 * sent. Text the caller typed must never reach the call log unchecked: `stats`
 * shows the log's model names to every signed-in account.
 */
export function assertAllowedModel(config: UserConfig, model: string): void {
  if (!isAllowedModel(config, model)) {
    throw new ModelCallError("model_not_allowed", "That model is not on this server's allowlist.");
  }
}

/** What the call log may record for a model the caller named: an allowlisted name, or nothing. */
export function loggedModel(config: UserConfig, model: string | undefined): string | null {
  return model !== undefined && isAllowedModel(config, model) ? model : null;
}

/** What the call log may record for a lens the caller named: a known lens, or nothing. */
export function loggedLens(config: UserConfig, lens: string | undefined): string | null {
  return lens !== undefined && Object.hasOwn(resolveLenses(config.lenses), lens) ? lens : null;
}

/**
 * The tracker for a tool call: the caller's, when the call is part of a larger
 * one or comes through the MCP layer, or a fresh one with the configured budget.
 */
export function trackerFor(
  context: ToolContext,
  tracker: CallTracker | undefined,
  requestedSeconds?: number,
): CallTracker {
  return tracker ?? newTracker(budgetFor(context.config, requestedSeconds));
}

/**
 * The time budget of one call, in milliseconds: the configured default, or
 * what the caller asked for, up to the configured most. The caller's figure
 * is a claim about how long its client waits, which the server cannot check.
 */
export function budgetFor(config: UserConfig, requestedSeconds: number | undefined): number {
  return requestedSeconds === undefined
    ? config.time.budget_ms
    : Math.min(requestedSeconds * 1000, config.time.max_budget_ms);
}

/** What the model client needs, taken from the tool context. Every model call gets a deadline. */
export function modelDeps(context: ToolContext, deadlineAt: number): ModelCallDeps {
  return {
    apiKey: context.apiKey,
    fetch: context.fetch,
    region: context.config.region,
    allowedModels: Object.values(context.config.models),
    maxOutputTokens: context.config.caps.max_output_tokens,
    deadlineAt,
    ...(context.callTimeoutMs === undefined ? {} : { timeoutMs: context.callTimeoutMs }),
  };
}

export function guardOptions(config: UserConfig, confirm: boolean | undefined) {
  return {
    maxInputChars: config.caps.max_input_chars,
    denylist: config.denylist,
    confirmNonConfidential: confirm === true,
  };
}
