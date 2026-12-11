// The model-calling tools, described once: what each plans to use, how it
// runs, and how its result is logged. The MCP layer runs a tool from here
// while the caller waits; a background job runs the same entry later. Both
// therefore make the same model calls and write the same log rows.

import { z } from "zod";
import type { UserConfig } from "../config/schema.ts";
import {
  type Ending,
  rowForChairman,
  rowForChallenge,
  rowForFullReview,
  rowForIndependentView,
  rowForPanel,
  type StartRow,
} from "../log.ts";
import { chairmanInput, runChairman } from "./chairman.ts";
import { challengeInput, runChallenge } from "./challenge.ts";
import { fullReviewInput, runFullReview } from "./full-review.ts";
import {
  type IndependentViewResult,
  independentViewInput,
  type PanelResult,
  runIndependentPanel,
  runIndependentView,
} from "./independent-view.ts";
import { loggedLens, loggedModel, type ToolContext, ToolInputError } from "./shared.ts";
import type { CallTracker } from "./stages.ts";

export type ModelToolName = StartRow["tool"];

/** What a call means to use, known before it runs. The final row says what was used. */
export type Plan = Pick<StartRow, "tool" | "second_model" | "chairman_model" | "lens" | "effort">;

/** How a result is logged: its metadata row, and an ending other than "completed" where it has one. */
export type Described = Pick<Ending, "row"> & Partial<Pick<Ending, "status" | "error" | "degraded">>;

export interface ModelTool<I, R extends object> {
  readonly name: ModelToolName;
  /** The tool's input fields. The MCP layer adds `background` to these. */
  readonly input: z.ZodRawShape;
  /** The input as a strict object: an unknown field is refused. */
  readonly schema: z.ZodType<I>;
  plan(input: I, config: UserConfig): Plan;
  run(input: I, context: ToolContext, tracker: CallTracker): Promise<R>;
  describe(result: R): Described;
}

const NOT_USED = { second_model: null, chairman_model: null, lens: null, effort: null } as const;

function define<S extends z.ZodRawShape, R extends object>(
  name: ModelToolName,
  input: S,
  rest: Omit<ModelTool<z.infer<z.ZodObject<S>>, R>, "name" | "input" | "schema">,
): ModelTool<z.infer<z.ZodObject<S>>, R> {
  return { name, input, schema: z.strictObject(input) as z.ZodType<z.infer<z.ZodObject<S>>>, ...rest };
}

export const independentView = define("independent_view", independentViewInput, {
  plan: (input, config) => ({
    ...NOT_USED,
    tool: "independent_view",
    // A panel names no single model: its models are in the stage rows.
    // Only names this server knows are logged: `stats` shows them to every account.
    second_model:
      input.models === undefined
        ? input.model === undefined
          ? config.models.second
          : loggedModel(config, input.model)
        : null,
    lens: loggedLens(config, input.lens),
    effort: input.effort ?? config.effort.second,
  }),
  run: (input, context, tracker): Promise<IndependentViewResult | PanelResult> =>
    input.models === undefined
      ? runIndependentView(input, context, { tracker })
      : runIndependentPanel(input, context, { tracker }),
  describe: (result) => ({ row: "panel" in result ? rowForPanel(result) : rowForIndependentView(result) }),
});

export const challenge = define("challenge", challengeInput, {
  plan: (input, config) => ({
    ...NOT_USED,
    tool: "challenge",
    second_model: input.model === undefined ? config.models.second : loggedModel(config, input.model),
    lens: loggedLens(config, input.lens),
    effort: input.effort ?? config.effort.second,
  }),
  run: (input, context, tracker) => runChallenge(input, context, { tracker }),
  describe: (result) => ({ row: rowForChallenge(result) }),
});

export const chairman = define("chairman", chairmanInput, {
  plan: (input, config) => ({
    ...NOT_USED,
    tool: "chairman",
    chairman_model: input.model === undefined ? config.models.chairman : loggedModel(config, input.model),
    effort: input.effort ?? config.effort.chairman,
  }),
  run: (input, context, tracker) => runChairman(input, context, { tracker }),
  describe: (result) => ({ row: rowForChairman(result) }),
});

export const fullReview = define("full_review", fullReviewInput, {
  plan: (input, config) => ({
    ...NOT_USED,
    tool: "full_review",
    second_model: config.models.second,
    chairman_model: config.models.chairman,
    effort: input.effort ?? config.effort.second,
  }),
  run: (input, context, tracker) => runFullReview(input, context, { tracker }),
  describe: (result) => ({
    row: rowForFullReview(result),
    degraded: result.degraded_reason,
    // The review ended because the chairman ran out of time, not because it finished.
    ...(result.chairman_error === "timeout" ? { status: "timed_out" as const, error: "timeout" } : {}),
  }),
});

/**
 * A tool with its input and result types set aside, for code that is handed
 * the tool's name and its input as data: a background job. `parse` checks the
 * input against the tool's own schema first, so nothing reaches `run` unchecked.
 */
export interface NamedTool {
  readonly name: ModelToolName;
  /** Throws a ToolInputError when the input does not fit the tool's schema. Never quotes the input. */
  parse(input: unknown): unknown;
  plan(parsed: unknown, config: UserConfig): Plan;
  run(parsed: unknown, context: ToolContext, tracker: CallTracker): Promise<object>;
  describe(result: object): Described;
}

function named<I, R extends object>(tool: ModelTool<I, R>): NamedTool {
  return {
    name: tool.name,
    parse(input) {
      const parsed = tool.schema.safeParse(input);
      if (!parsed.success) {
        throw new ToolInputError("The arguments do not fit this tool's input schema.");
      }
      return parsed.data;
    },
    // `parsed` is what `parse` returned, so it is an `I`; a result is what `run` returned, so it is an `R`.
    plan: (parsed, config) => tool.plan(parsed as I, config),
    run: (parsed, context, tracker) => tool.run(parsed as I, context, tracker),
    describe: (result) => tool.describe(result as R),
  };
}

const BY_NAME: Readonly<Record<ModelToolName, NamedTool>> = {
  independent_view: named(independentView),
  challenge: named(challenge),
  chairman: named(chairman),
  full_review: named(fullReview),
};

export function toolNamed(name: ModelToolName): NamedTool {
  return BY_NAME[name];
}
