// challenge: the second model attacks a piece of work. The work can be the
// assistant's answer or the user's own draft or plan.

import { z } from "zod";
import {
  type ChallengeOutput,
  challengeIsEmpty,
  challengeOutput,
  challengePrompt,
  PROMPT_VERSION,
} from "../config/prompts.ts";
import { enforceGuards } from "../guard.ts";
import { callModel, type ModelCallResult } from "../openrouter/client.ts";
import {
  assertAllowedModel,
  fields,
  guardOptions,
  modelDeps,
  pickLens,
  type ToolContext,
  trackerFor,
} from "./shared.ts";
import { type CallTracker, runStage } from "./stages.ts";

export const challengeInput = {
  material: z
    .string()
    .min(1)
    .describe(
      "The work to challenge, verbatim: your answer exactly as shown to the user, or the user's draft or plan.",
    ),
  author: z
    .enum(["claude", "user"])
    .describe('Who wrote the material: "claude" for your own answer, "user" for theirs.'),
  question: z
    .string()
    .optional()
    .describe("What the material is trying to answer or achieve, in the user's words where possible."),
  context: fields.context,
  lens: fields.lens,
  effort: fields.effort,
  time_budget_s: fields.time_budget_s,
  model: z
    .string()
    .optional()
    .describe(
      "An OpenRouter model ID from this server's allowlist. Defaults to the configured second model.",
    ),
  confirm_non_confidential: fields.confirm_non_confidential,
};

const inputSchema = z.strictObject(challengeInput);
export type ChallengeInput = z.infer<typeof inputSchema>;

export interface ChallengeResult extends ModelCallResult<ChallengeOutput> {
  readonly call_id: string;
  readonly lens: string;
  readonly author: "claude" | "user";
  readonly prompt_version: string;
}

export async function runChallenge(
  input: ChallengeInput,
  context: ToolContext,
  options: { readonly tracker?: CallTracker } = {},
): Promise<ChallengeResult> {
  const { config } = context;
  const lens = pickLens(config, input.lens);
  const tracker = trackerFor(context, options.tracker, input.time_budget_s);
  const model = input.model ?? config.models.second;
  // Allowlist first, so an unknown model is refused before it is logged or sent.
  assertAllowedModel(config, model);

  enforceGuards(
    { material: input.material, question: input.question, context: input.context },
    guardOptions(config, input.confirm_non_confidential),
  );

  const result = await runStage(tracker, "second", model, () =>
    callModel(
      {
        model,
        effort: input.effort ?? config.effort.second,
        ...challengePrompt({
          persona: config.persona,
          lensText: lens.text,
          material: input.material,
          author: input.author,
          question: input.question,
          context: input.context,
        }),
        output: challengeOutput,
        outputName: "challenge",
        isEmpty: challengeIsEmpty,
      },
      modelDeps(context, tracker.deadlineAt),
    ),
  );

  return {
    call_id: tracker.callId,
    lens: lens.name,
    author: input.author,
    prompt_version: PROMPT_VERSION,
    ...result,
  };
}
