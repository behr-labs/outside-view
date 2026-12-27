// chairman: a model from a third lab compares two answers to the same
// question and rules. It does not write a merged answer.
//
// The server, not the assistant, anonymises the answers: they are relabelled
// "A" and "B" and shuffled here, and the chairman never sees who wrote which.
// Writing style can still give an author away, so this reduces bias; it does
// not remove it.

import { z } from "zod";
import {
  type ChairmanOutput,
  chairmanIsEmpty,
  chairmanOutput,
  chairmanPrompt,
  PROMPT_VERSION,
} from "../config/prompts.ts";
import { enforceGuards } from "../guard.ts";
import { callModel, type Effort, ModelCallError, type ModelCallResult } from "../openrouter/client.ts";
import { vendorOf } from "../openrouter/policy.ts";
import { fields, guardOptions, modelDeps, type ToolContext, ToolInputError, trackerFor } from "./shared.ts";
import { type CallTracker, runStage } from "./stages.ts";

/** How the assistant's own answer is tagged. */
export const CLAUDE_SOURCE = "anthropic/claude";

const sourceModel = z
  .string()
  // The mark of a "latest" alias is allowed: a result names its model that way when the alias was asked for.
  .regex(/^~?[a-z0-9][a-z0-9._-]*\/[a-z0-9][a-z0-9._:-]*$/i)
  .describe(`Who wrote the answer, as vendor/model. Use "${CLAUDE_SOURCE}" for your own answer.`);

export const chairmanInput = {
  question: z.string().min(1).describe("The question both answers respond to: the user's message, verbatim."),
  answers: z
    .array(
      z.strictObject({
        source_model: sourceModel,
        text: z.string().min(1).describe("The answer, complete and unedited."),
      }),
    )
    .length(2)
    .describe("Exactly two answers to the same question, from two different sources."),
  context: fields.context,
  model: z
    .string()
    .optional()
    .describe(
      "An OpenRouter model ID from this server's allowlist. Defaults to the configured chairman. Its vendor must differ from the vendor of every answer.",
    ),
  effort: fields.effort,
  time_budget_s: fields.time_budget_s,
  confirm_non_confidential: fields.confirm_non_confidential,
};

const inputSchema = z.strictObject(chairmanInput);
export type ChairmanInput = z.infer<typeof inputSchema>;

export type Label = "A" | "B";

export interface ChairmanResult extends ModelCallResult<ChairmanOutput> {
  readonly call_id: string;
  readonly prompt_version: string;
  /** Which source wrote which anonymised answer. Returned to the caller only; the chairman never sees it. */
  readonly mapping: Readonly<Record<Label, string>>;
  /** The source the chairman found more reliable overall, or null if it could not be read. */
  readonly more_reliable_source: string | "no_clear_difference" | null;
}

export interface ChairmanOptions {
  /** Returns true to put the first answer under label A. Injected so tests can fix the order. */
  readonly firstIsA?: () => boolean;
  readonly effort?: Effort;
  /** True when the inputs have already passed the guards as part of a larger call. */
  readonly guarded?: boolean;
  readonly tracker?: CallTracker;
}

function coinFlip(): boolean {
  const byte = new Uint8Array(1);
  crypto.getRandomValues(byte);
  return ((byte[0] ?? 0) & 1) === 0;
}

/**
 * The chairman must come from a different vendor than every answer it judges,
 * so that no lab marks its own work. Throws a ToolInputError otherwise.
 */
export function assertVendorIndependence(chairmanModel: string, sources: readonly string[]): void {
  const chairmanVendor = vendorOf(chairmanModel);
  for (const source of sources) {
    if (vendorOf(source) === chairmanVendor) {
      throw new ToolInputError(
        "The chairman must come from a different vendor than every answer it judges, and here it shares " +
          "a vendor with one of them. Choose another chairman model.",
      );
    }
  }
}

export async function runChairman(
  input: ChairmanInput,
  context: ToolContext,
  options: ChairmanOptions = {},
): Promise<ChairmanResult> {
  const { config } = context;
  const [first, second] = input.answers;
  if (first === undefined || second === undefined || input.answers.length !== 2) {
    throw new ToolInputError("Give exactly two answers.");
  }
  const model = input.model ?? config.models.chairman;
  // Allowlist first, so an unknown model is reported as exactly that.
  if (!Object.values(config.models).includes(model)) {
    throw new ModelCallError("model_not_allowed", "That model is not on this server's allowlist.");
  }
  assertVendorIndependence(model, [first.source_model, second.source_model]);

  if (options.guarded !== true) {
    enforceGuards(
      {
        question: input.question,
        context: input.context,
        "first answer": first.text,
        "second answer": second.text,
      },
      guardOptions(config, input.confirm_non_confidential),
    );
  }

  const firstIsA = (options.firstIsA ?? coinFlip)();
  const a = firstIsA ? first : second;
  const b = firstIsA ? second : first;
  const mapping: Record<Label, string> = { A: a.source_model, B: b.source_model };

  const tracker = trackerFor(context, options.tracker, input.time_budget_s);
  const result = await runStage(tracker, "chairman", model, () =>
    callModel(
      {
        model,
        effort: options.effort ?? input.effort ?? config.effort.chairman,
        // Plain text and labels only: no source names reach the chairman.
        ...chairmanPrompt({
          persona: config.persona,
          question: input.question,
          context: input.context,
          answers: [
            { label: "A", text: a.text },
            { label: "B", text: b.text },
          ],
        }),
        output: chairmanOutput,
        outputName: "chairman_ruling",
        isEmpty: chairmanIsEmpty,
      },
      modelDeps(context, tracker.deadlineAt),
    ),
  );

  const pick = result.response?.more_reliable_overall;
  const moreReliable = pick === undefined ? null : pick === "no_clear_difference" ? pick : mapping[pick];

  return {
    call_id: tracker.callId,
    prompt_version: PROMPT_VERSION,
    mapping,
    more_reliable_source: moreReliable,
    ...result,
  };
}
