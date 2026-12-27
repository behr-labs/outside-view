// record_outcome and stats: the two tools that only touch the call log. They
// send nothing to any outside system.

import { z } from "zod";
import { VERSION } from "../config/meta.ts";
import { recordOutcome } from "../log.ts";
import { computeStats, type Stats } from "../stats.ts";
import { type ToolContext, ToolInputError } from "./shared.ts";

export const recordOutcomeInput = {
  call_id: z.uuid().describe("The call_id returned by the review this outcome is about."),
  changed_answer: z
    .boolean()
    .describe(
      "True if the review altered your final recommendation in substance. False if you held your position.",
    ),
  rating: z
    .enum(["useful", "noise"])
    .optional()
    .describe("Only if the user volunteers a rating. Never ask for one and never guess one."),
};

const recordSchema = z.strictObject(recordOutcomeInput);
export type RecordOutcomeInput = z.infer<typeof recordSchema>;

export const statsInput = {
  days: z.number().int().min(1).max(3650).optional().describe("How many days back to look. Defaults to 30."),
};

const statsSchema = z.strictObject(statsInput);
export type StatsInput = z.infer<typeof statsSchema>;

function requireDb(context: ToolContext): D1Database {
  if (context.db === undefined) {
    throw new ToolInputError("The call log is not available on this server.");
  }
  return context.db;
}

export async function runRecordOutcome(
  input: RecordOutcomeInput,
  context: ToolContext,
): Promise<{ recorded: true; call_id: string }> {
  const found = await recordOutcome(requireDb(context), input.call_id, input.changed_answer, input.rating);
  if (!found) {
    throw new ToolInputError("No call with that call_id is in the log.");
  }
  return { recorded: true, call_id: input.call_id };
}

/** What is running, so the person who deployed it can tell. Only a signed-in caller gets this far. */
export interface ServerIdentity {
  readonly version: string;
  readonly commit: string | null;
}

export async function runStats(
  input: StatsInput,
  context: ToolContext,
): Promise<Stats & { readonly server: ServerIdentity }> {
  const stats = await computeStats(
    requireDb(context),
    input.days ?? 30,
    context.config.stats,
    context.config.jobs.budget_ms,
  );
  return { ...stats, server: { version: VERSION, commit: context.commit ?? null } };
}
