// full_review: the normal entry point. Two model calls in sequence: an
// independent view from the second model (always through the neutral lens),
// then the chairman's comparison of that answer with the assistant's.
//
// The two cannot run at the same time. The chairman compares the second
// model's answer with the assistant's, so it cannot start before that answer
// is in. Nothing else in a review is independent of both.
//
// There is no lens input. A lens changes the question the second model
// answers, and the chairman can only compare answers to the same question.
//
// Time. The whole call works to one budget (`time.budget_ms`, or what the
// caller asked for with `time_budget_s`). The chairman
// is started only when at least `time.chairman_reserve_ms` of it is left;
// starting it with less would spend money on a call that is then cut off.
// When the budget is too small for both calls, the second model gets all of
// it and the review comes back in two steps: this call returns the second
// opinion with `degraded_reason: "chairman_deferred"`, and the caller finishes
// with one `chairman` call, which has a budget of its own. The answers travel
// with the caller between the two calls; the server keeps nothing.
//
// A review can come back degraded for other reasons. If the second model gave
// no answer, the chairman is not called: a ruling on one answer is not a
// comparison. If the chairman's call fails, runs out of time or its ruling is
// unusable, the second opinion already paid for is still returned. Either way
// the result says so and carries no ruling.

import { z } from "zod";
import { DEFAULT_LENS } from "../config/lenses.ts";
import { MIN_ANSWER_CHARS } from "../config/prompts.ts";
import { enforceGuards } from "../guard.ts";
import { ModelCallError, type ModelCallErrorCode } from "../openrouter/client.ts";
import {
  assertVendorIndependence,
  type ChairmanOptions,
  type ChairmanResult,
  CLAUDE_SOURCE,
  runChairman,
} from "./chairman.ts";
import { type IndependentViewResult, runIndependentView } from "./independent-view.ts";
import { fields, guardOptions, type ToolContext, trackerFor } from "./shared.ts";
import { assertNotStopped, type CallTracker, totalCost } from "./stages.ts";
import { assertWebAllowed, linkedToSources } from "./web.ts";

/** What the caller is told when a review has a second opinion but no ruling. */
export const FINISH_WITH_CHAIRMAN =
  "There is no ruling yet. To finish the review, call `chairman` with the same `question` and `context` and two answers: " +
  "your own answer (source_model anthropic/claude) and `second_opinion.response.answer` (source_model `second_opinion.model`). " +
  "That call has its own time budget. Until then, present this as a second opinion only, not as a comparison.";

export const fullReviewInput = {
  question: z
    .string()
    .min(1)
    .describe(
      "The user's message, verbatim. Do not paraphrase, tidy or summarise it. If it depends on earlier turns, put those facts in `context`.",
    ),
  claude_answer: z.string().min(1).describe("Your answer, verbatim, exactly as shown to the user."),
  context: fields.context,
  effort: fields.effort,
  time_budget_s: fields.time_budget_s,
  confirm_non_confidential: fields.confirm_non_confidential,
  web: fields.web,
};

const inputSchema = z.strictObject(fullReviewInput);
export type FullReviewInput = z.infer<typeof inputSchema>;

/** Why a review has no ruling. */
export type DegradedReason = "second_opinion_empty" | "chairman_failed" | "chairman_deferred";

export interface FullReviewResult {
  readonly call_id: string;
  /** True when the review did not complete: there is no ruling to present. */
  readonly degraded: boolean;
  readonly degraded_reason: DegradedReason | null;
  /** The code of the chairman's failed call, when that is the reason. Never content. */
  readonly chairman_error: ModelCallErrorCode | null;
  /**
   * The chairman's call, with the A/B mapping. Null when it was not made or
   * failed outright. Present, with a null response, when its reply was unusable.
   */
  readonly chairman: ChairmanResult | null;
  /** The second model's full response. */
  readonly second_opinion: IndependentViewResult;
  readonly mapping: ChairmanResult["mapping"] | null;
  /** How to finish a review that has a second opinion but no ruling. Null otherwise. Fixed text. */
  readonly next_step: string | null;
  readonly total_cost_usd: number | null;
  readonly total_latency_ms: number;
}

export interface FullReviewOptions extends Pick<ChairmanOptions, "firstIsA"> {
  readonly tracker?: CallTracker;
}

export async function runFullReview(
  input: FullReviewInput,
  context: ToolContext,
  options: FullReviewOptions = {},
): Promise<FullReviewResult> {
  const { config } = context;
  const tracker = trackerFor(context, options.tracker, input.time_budget_s);
  const { startedAt, deadlineAt } = tracker;
  const budget = deadlineAt - startedAt;
  const reserve = config.time.chairman_reserve_ms;

  // Guard everything the caller supplied, once, before the first call. The
  // second model's answer is not user input and is not put through the tripwire.
  enforceGuards(
    { question: input.question, "Claude answer": input.claude_answer, context: input.context },
    guardOptions(config, input.confirm_non_confidential),
  );

  if (input.web === true) {
    assertWebAllowed(context);
  }

  // Check the chairman can judge both sources before paying for the first call.
  assertVendorIndependence(config.models.chairman, [CLAUDE_SOURCE, config.models.second]);

  // The second model stops early enough to leave the chairman its reserve,
  // unless that would take more than half the budget from it. Then both calls
  // do not fit in one budget: the second model gets all of it and the
  // chairman runs in this call only if the answer came back quickly.
  const secondDeadline = budget - reserve >= budget / 2 ? deadlineAt - reserve : deadlineAt;
  const second = await runIndependentView(
    {
      question: input.question,
      context: input.context,
      lens: DEFAULT_LENS,
      ...(input.effort === undefined ? {} : { effort: input.effort }),
      // Only the second model searches. The chairman compares the answers; it gets the second answer's text, not the findings.
      ...(input.web === true ? { web: true } : {}),
    },
    context,
    { guarded: true, deadlineAt: secondDeadline, tracker },
  );
  const total = (): number | null => totalCost(tracker.stages.map((stage) => stage.cost_usd));
  const degraded = (
    reason: DegradedReason,
    chairman: ChairmanResult | null = null,
    error: ModelCallErrorCode | null = null,
  ): FullReviewResult => ({
    call_id: tracker.callId,
    degraded: true,
    degraded_reason: reason,
    chairman_error: error,
    chairman,
    second_opinion: second,
    mapping: null,
    next_step: reason === "second_opinion_empty" ? null : FINISH_WITH_CHAIRMAN,
    total_cost_usd: total(),
    total_latency_ms: Date.now() - startedAt,
  });

  // If the reply did not fit the shape but is long enough to be an answer,
  // the chairman still gets its text. A short unparsed reply is not one.
  const secondText = second.response?.answer ?? second.raw_text ?? "";
  if (second.empty_answer || secondText.trim().length < MIN_ANSWER_CHARS) {
    return degraded("second_opinion_empty");
  }

  // Nobody is waiting any more: do not pay for a second call.
  await assertNotStopped(tracker);

  if (deadlineAt - Date.now() < reserve) {
    return degraded("chairman_deferred");
  }

  let chairman: ChairmanResult;
  try {
    chairman = await runChairman(
      {
        question: input.question,
        context: input.context,
        answers: [
          { source_model: CLAUDE_SOURCE, text: input.claude_answer },
          { source_model: second.model, text: secondText },
        ],
      },
      context,
      {
        ...(options.firstIsA === undefined ? {} : { firstIsA: options.firstIsA }),
        ...(input.effort === undefined ? {} : { effort: input.effort }),
        guarded: true,
        tracker,
      },
    );
  } catch (error) {
    if (error instanceof ModelCallError) {
      return degraded("chairman_failed", null, error.code);
    }
    throw error;
  }
  // The chairman read an answer written after a web search, so its text is held to the same sources.
  if (second.web !== undefined) {
    const { response, raw_text = "" } = chairman;
    chairman = {
      ...chairman,
      ...linkedToSources(second.web, raw_text === "" ? { response } : { response, raw_text }).reply,
    };
  }
  if (chairman.response === null) {
    return degraded("chairman_failed", chairman);
  }

  return {
    call_id: tracker.callId,
    degraded: false,
    degraded_reason: null,
    chairman_error: null,
    chairman,
    second_opinion: second,
    mapping: chairman.mapping,
    next_step: null,
    total_cost_usd: total(),
    total_latency_ms: Date.now() - startedAt,
  };
}
