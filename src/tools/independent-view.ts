// independent_view: the second model answers the question cold, without
// seeing the assistant's own answer.

import { z } from "zod";
import {
  type IndependentViewOutput,
  independentViewIsEmpty,
  independentViewOutput,
  independentViewPrompt,
  independentViewWebOutput,
  PROMPT_VERSION,
} from "../config/prompts.ts";
import { enforceGuards } from "../guard.ts";
import {
  callModel,
  type Effort,
  ModelCallError,
  type ModelCallErrorCode,
  type ModelCallResult,
} from "../openrouter/client.ts";
import {
  assertAllowedModel,
  fields,
  guardOptions,
  modelDeps,
  pickLens,
  type ToolContext,
  ToolInputError,
  trackerFor,
} from "./shared.ts";
import {
  assertNotStopped,
  type CallTracker,
  runStage,
  runTogether,
  type StageStatus,
  totalCost,
} from "./stages.ts";
import {
  assertWebAllowed,
  linkedToSources,
  runWebSearch,
  type WebEvidence,
  type WebReport,
  webReport,
} from "./web.ts";

export { type ToolContext, ToolInputError } from "./shared.ts";

/** The most models one panel may hold. */
export const MAX_PANEL = 3;

/** Input fields, as zod types. The MCP layer turns these into the tool's input schema. */
export const independentViewInput = {
  question: z
    .string()
    .min(1)
    .describe(
      "The user's message, verbatim. Do not paraphrase, tidy or summarise it. If it depends on earlier turns, put those facts in `context`.",
    ),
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
  models: z
    .array(z.string())
    .min(2)
    .max(MAX_PANEL)
    .optional()
    .describe(
      `A panel: two or ${MAX_PANEL} different model IDs from this server's allowlist, asked the same question at the same time. ` +
        "The call takes as long as the slowest of them, not the sum, and costs the sum. Use it in place of `model`, " +
        "and only when the user asks for more than one outside view. The result has one entry per model under `panel`.",
    ),
  confirm_non_confidential: fields.confirm_non_confidential,
  web: fields.web,
};

const inputSchema = z.strictObject(independentViewInput);
export type IndependentViewInput = z.infer<typeof inputSchema>;

export interface IndependentViewResult extends Omit<ModelCallResult<IndependentViewOutput>, "web_sources"> {
  readonly call_id: string;
  readonly lens: string;
  readonly prompt_version: string;
  /** Present only when the call searched the web: its sources, findings and the claims resting on them. */
  readonly web?: WebReport;
}

/** One model's place on a panel: its view, or why there is none. */
export interface PanelSeat {
  readonly model: string;
  readonly status: StageStatus;
  /** The code of the failed call. Never content. */
  readonly error: ModelCallErrorCode | null;
  readonly view: IndependentViewResult | null;
}

/** What independent_view returns when it was given `models`. */
export interface PanelResult {
  readonly call_id: string;
  readonly lens: string;
  readonly effort: Effort;
  readonly prompt_version: string;
  /** One seat per model, in the order asked. The seats ran at the same time. */
  readonly panel: readonly PanelSeat[];
  readonly total_cost_usd: number | null;
  readonly total_latency_ms: number;
}

export interface RunOptions {
  /** Findings of a search already run for this call (a panel searches once for every seat). */
  readonly evidence?: WebEvidence;
  /** True when the inputs have already passed the guards as part of a larger call. */
  readonly guarded?: boolean;
  /** Earlier than the tracker's deadline when a later stage needs time kept back. */
  readonly deadlineAt?: number;
  readonly tracker?: CallTracker;
}

export async function runIndependentView(
  input: IndependentViewInput,
  context: ToolContext,
  options: RunOptions = {},
): Promise<IndependentViewResult> {
  const { config } = context;
  if (input.models !== undefined) {
    throw new ToolInputError("Give `model` or `models`, not both. A panel is run with runIndependentPanel.");
  }
  const lens = pickLens(config, input.lens);
  const tracker = trackerFor(context, options.tracker, input.time_budget_s);
  const model = input.model ?? config.models.second;
  // Allowlist first, so an unknown model is refused before it is logged or sent.
  assertAllowedModel(config, model);

  // Guards run before anything is sent anywhere.
  if (options.guarded !== true) {
    enforceGuards(
      { question: input.question, context: input.context },
      guardOptions(config, input.confirm_non_confidential),
    );
  }

  const deadlineAt = options.deadlineAt ?? tracker.deadlineAt;
  let evidence = options.evidence;
  if (evidence === undefined && input.web === true) {
    evidence = await runWebSearch(input.question, model, context, tracker, deadlineAt);
    await assertNotStopped(tracker);
  }

  const prompt = independentViewPrompt({
    persona: config.persona,
    lensText: lens.text,
    question: input.question,
    context: input.context,
    ...(evidence === undefined ? {} : { webFindings: evidence.findings }),
  });
  const effort = input.effort ?? config.effort.second;
  const deps = modelDeps(context, deadlineAt);

  if (evidence === undefined) {
    const result = await runStage(tracker, "second", model, () =>
      callModel(
        {
          model,
          effort,
          ...prompt,
          output: independentViewOutput,
          outputName: "independent_view",
          isEmpty: independentViewIsEmpty,
        },
        deps,
      ),
    );
    return { call_id: tracker.callId, lens: lens.name, prompt_version: PROMPT_VERSION, ...result };
  }

  const found = evidence;
  const result = await runStage(tracker, "second", model, () =>
    callModel(
      {
        model,
        effort,
        ...prompt,
        output: independentViewWebOutput,
        outputName: "independent_view",
        isEmpty: independentViewIsEmpty,
      },
      deps,
    ),
  );
  // A reply that did not fit the shape is not passed on as raw text: its web
  // claims would skip the check that ties each one to a finding.
  const { response, raw_text: _raw, ...rest } = result;
  const { web_claims: claims = [], ...view } = response ?? {};
  const { reply, removed } = linkedToSources(found, view as IndependentViewOutput);
  return {
    call_id: tracker.callId,
    lens: lens.name,
    prompt_version: PROMPT_VERSION,
    ...rest,
    response: response === null ? null : reply,
    web: webReport(found, claims, removed),
  };
}

/**
 * A panel: several models answer the same question cold, at the same time.
 * No seat reads another's answer, so nothing here has to wait for anything
 * else and the call takes as long as its slowest seat.
 *
 * A seat that fails or runs out of time is reported as such next to the seats
 * that answered. If no seat answered, the first failure is thrown.
 */
export async function runIndependentPanel(
  input: IndependentViewInput,
  context: ToolContext,
  options: Pick<RunOptions, "tracker"> = {},
): Promise<PanelResult> {
  const { config } = context;
  const models = input.models ?? [];
  if (input.model !== undefined) {
    throw new ToolInputError("Give `model` or `models`, not both.");
  }
  if (models.length < 2 || models.length > MAX_PANEL || new Set(models).size !== models.length) {
    throw new ToolInputError(`A panel needs two to ${MAX_PANEL} different models.`);
  }
  // Allowlist first, for every seat, so that nothing is paid for when one seat cannot be called.
  for (const model of models) {
    assertAllowedModel(config, model);
  }
  const lens = pickLens(config, input.lens);
  const tracker = trackerFor(context, options.tracker, input.time_budget_s);
  enforceGuards(
    { question: input.question, context: input.context },
    guardOptions(config, input.confirm_non_confidential),
  );

  // One search for the whole panel, made with the first seat's model: every seat answers from the same findings.
  let evidence: WebEvidence | undefined;
  if (input.web === true) {
    assertWebAllowed(context);
    evidence = await runWebSearch(input.question, models[0] ?? "", context, tracker, tracker.deadlineAt);
    await assertNotStopped(tracker);
  }

  const { models: _panel, ...shared } = input;
  // Each seat is a stage of the one tool call: same tracker, same deadline.
  const settled = await runTogether(
    models.map(
      (model) => () =>
        runIndependentView({ ...shared, model }, context, {
          guarded: true,
          tracker,
          ...(evidence === undefined ? {} : { evidence }),
        }),
    ),
  );

  const panel = settled.map((seat, index): PanelSeat => {
    const model = models[index] ?? "";
    if (seat.ok) {
      // A seat's own call_id would name no row in the log: the panel is one call.
      return { model, status: "completed", error: null, view: { ...seat.value, call_id: tracker.callId } };
    }
    if (!(seat.error instanceof ModelCallError)) {
      throw seat.error;
    }
    return {
      model,
      status: seat.error.code === "timeout" ? "timed_out" : "failed",
      error: seat.error.code,
      view: null,
    };
  });
  if (panel.every((seat) => seat.view === null)) {
    throw settled.find((seat) => !seat.ok)?.error;
  }

  return {
    call_id: tracker.callId,
    lens: lens.name,
    effort: input.effort ?? config.effort.second,
    prompt_version: PROMPT_VERSION,
    panel,
    total_cost_usd: totalCost(tracker.stages.map((stage) => stage.cost_usd)),
    total_latency_ms: Date.now() - tracker.startedAt,
  };
}
