import { describe, expect, it } from "vitest";
import { BUILT_IN_LENSES } from "../src/config/lenses.ts";
import {
  chairmanIsEmpty,
  chairmanOutput,
  challengeIsEmpty,
  independentViewIsEmpty,
  independentViewOutput,
} from "../src/config/prompts.ts";
import { parseUserConfig } from "../src/config/schema.ts";
import { GuardError } from "../src/guard.ts";
import { assertVendorIndependence, CLAUDE_SOURCE, runChairman } from "../src/tools/chairman.ts";
import { runChallenge } from "../src/tools/challenge.ts";
import { runFullReview } from "../src/tools/full-review.ts";
import { runIndependentPanel, runIndependentView } from "../src/tools/independent-view.ts";
import { chairman, challenge, independentView } from "../src/tools/registry.ts";
import { ToolInputError } from "../src/tools/shared.ts";
import { CallStoppedError, type CallTracker, newTracker } from "../src/tools/stages.ts";
import { servedModel } from "./helpers.ts";

// Invented content throughout. The model provider is faked.
const QUESTION = "INVENTED-QUESTION should the bakery open on Sundays?";
const CLAUDE_ANSWER = "INVENTED-CLAUDE-ANSWER yes, open on Sundays.";
const SECOND_ANSWER =
  "INVENTED-SECOND-ANSWER no, stay closed. Sunday footfall is too low to cover the wages, and the " +
  "staff need the day off to stay through the busy season.";
const SECOND_MODEL = "google/gemini-4-neon";
const CHAIRMAN_MODEL = "~openai/gpt-astra-latest";
const FALLBACK_MODEL = "openai/gpt-6.2-sol";

const twoAnswers = [
  { source_model: CLAUDE_SOURCE, text: CLAUDE_ANSWER },
  { source_model: SECOND_MODEL, text: SECOND_ANSWER },
];

/** A model provider that never answers: the call ends only when its time limit fires. */
const neverReplies = ((_input: RequestInfo | URL, init?: RequestInit) =>
  new Promise<Response>((_resolve, reject) => {
    const signal = init?.signal;
    signal?.addEventListener("abort", () => reject(signal.reason), { once: true });
  })) as typeof fetch;

/** A tracker for a call with `budgetMs` in all, of which `elapsedMs` are already gone. */
function trackerAt(budgetMs: number, elapsedMs: number): CallTracker {
  const startedAt = Date.now() - elapsedMs;
  return {
    callId: crypto.randomUUID(),
    startedAt,
    deadlineAt: startedAt + budgetMs,
    stages: [],
    stopped: () => false,
  };
}

const viewReply = {
  answer: SECOND_ANSWER,
  claims: [{ claim: "Sunday footfall is low.", type: "fact", confidence: 60 }],
  weakest_assumption: "Staff are available.",
  opposing_case: "Competitors open on Sundays.",
  would_change_my_mind: "Footfall data.",
};

const challengeReply = {
  verdict: "partly_disagree",
  claims: [{ claim: "The cost estimate is unsupported.", type: "fact", confidence: 75 }],
  weakest_assumption: "Demand is flat.",
  opposing_case: "Stay closed.",
  would_change_my_mind: "A trial month.",
};

function rulingReply(pick: "A" | "B" | "no_clear_difference") {
  return {
    agreed_points: ["Both value staff wellbeing."],
    disagreements: [
      {
        issue: "Whether Sunday trade covers its cost",
        type: "fact",
        position_a: "It does.",
        position_b: "It does not.",
        better_supported: pick === "no_clear_difference" ? "neither" : pick,
        reason: "One cites numbers.",
        needs_verification: true,
      },
    ],
    more_reliable_overall: pick,
    confidence: 65,
    open_questions: ["How much does the owner value a day off?"],
  };
}

interface Sent {
  model: string;
  body: Record<string, unknown>;
  system: string;
  user: string;
}

function harness(rawConfig: Record<string, unknown> = {}, replies: Record<string, unknown> = {}) {
  const sent: Sent[] = [];
  const byModel: Record<string, unknown> = {
    [SECOND_MODEL]: viewReply,
    [CHAIRMAN_MODEL]: rulingReply("B"),
    ...replies,
  };
  const context = {
    config: parseUserConfig(JSON.stringify(rawConfig)),
    apiKey: "test-key-not-real",
    fetch: (async (_input: RequestInfo | URL, init?: RequestInit) => {
      const body = JSON.parse(String(init?.body)) as Record<string, unknown>;
      const model = String(body.model);
      const messages = body.messages as { role: string; content: string }[];
      sent.push({ model, body, system: messages[0]?.content ?? "", user: messages[1]?.content ?? "" });
      return Response.json({
        model: servedModel(model),
        provider: model.startsWith("google/") ? "Google" : "Azure",
        choices: [{ finish_reason: "stop", message: { content: JSON.stringify(byModel[model]) } }],
        usage: { prompt_tokens: 10, completion_tokens: 20, cost: 0.01 },
      });
    }) as typeof fetch,
  };
  return { sent, context };
}

describe("lenses", () => {
  it("ship the six built-in seats", () => {
    expect(Object.keys(BUILT_IN_LENSES).sort()).toEqual([
      "board_sceptic",
      "cfo",
      "competitor",
      "neutral",
      "premortem",
      "regulator",
    ]);
  });

  it("are placed ahead of the system prompt in independent_view and challenge", async () => {
    for (const lens of Object.keys(BUILT_IN_LENSES)) {
      const view = harness();
      await runIndependentView({ question: QUESTION, lens }, view.context);
      expect(view.sent[0]?.system.startsWith(BUILT_IN_LENSES[lens] ?? "missing")).toBe(true);

      const challenge = harness({}, { [SECOND_MODEL]: challengeReply });
      await runChallenge({ material: CLAUDE_ANSWER, author: "claude", lens }, challenge.context);
      expect(challenge.sent[0]?.system.startsWith(BUILT_IN_LENSES[lens] ?? "missing")).toBe(true);
    }
  });

  it("treat inherited object properties as unknown lens names", async () => {
    for (const lens of ["constructor", "toString", "__proto__", "hasOwnProperty"]) {
      const { sent, context } = harness();
      await expect(runIndependentView({ question: QUESTION, lens }, context)).rejects.toThrow(ToolInputError);
      expect(sent).toHaveLength(0);
    }
  });

  it("can be reworded or added through configuration", async () => {
    const { sent, context } = harness({
      lenses: { regulator: "An invented regulator.", owl: "Think like an owl." },
    });
    await runIndependentView({ question: QUESTION, lens: "regulator" }, context);
    await runIndependentView({ question: QUESTION, lens: "owl" }, context);
    expect(sent[0]?.system.startsWith("An invented regulator.")).toBe(true);
    expect(sent[1]?.system.startsWith("Think like an owl.")).toBe(true);
  });
});

describe("challenge", () => {
  it("sends the material to the second model with the instruction to attack it", async () => {
    const { sent, context } = harness({}, { [SECOND_MODEL]: challengeReply });
    const result = await runChallenge(
      { material: CLAUDE_ANSWER, author: "claude", question: QUESTION, context: "INVENTED-CONTEXT" },
      context,
    );
    expect(sent).toHaveLength(1);
    expect(sent[0]?.model).toBe(SECOND_MODEL);
    expect(sent[0]?.system).toContain("Find where it is wrong");
    expect(sent[0]?.system).toContain("Do not invent disagreement");
    expect(sent[0]?.user).toContain(CLAUDE_ANSWER);
    expect(sent[0]?.user).toContain(QUESTION);
    expect(sent[0]?.user).toContain("INVENTED-CONTEXT");
    expect(sent[0]?.user).toContain("written by an AI assistant");
    expect(result.response?.verdict).toBe("partly_disagree");
    expect(result.author).toBe("claude");
    expect(result.lens).toBe("neutral");
    expect(JSON.stringify(result)).not.toContain("INVENTED-CLAUDE-ANSWER");
  });

  it("says when the user wrote the material", async () => {
    const { sent, context } = harness({}, { [SECOND_MODEL]: challengeReply });
    const result = await runChallenge({ material: "INVENTED-DRAFT plan", author: "user" }, context);
    expect(sent[0]?.user).toContain("written by the person asking");
    expect(result.author).toBe("user");
  });

  it("rejects a reply shaped like an independent view", async () => {
    const { context } = harness();
    const result = await runChallenge({ material: CLAUDE_ANSWER, author: "claude" }, context);
    expect(result.parse_failed).toBe(true);
  });

  it("stops at the tripwire on material, question or context", async () => {
    for (const input of [
      { material: "about zebra", author: "user" as const },
      { material: "plain", author: "user" as const, question: "zebra?" },
      { material: "plain", author: "user" as const, context: "zebra facts" },
    ]) {
      const { sent, context } = harness({ denylist: ["zebra"] });
      await expect(runChallenge(input, context)).rejects.toThrow(GuardError);
      expect(sent).toHaveLength(0);
    }
  });
});

describe("chairman vendor independence", () => {
  it("requires the chairman's vendor to differ from every answer's", () => {
    expect(() => assertVendorIndependence("openai/judge", [CLAUDE_SOURCE, "google/second"])).not.toThrow();
    expect(() => assertVendorIndependence("openai/judge", [CLAUDE_SOURCE, "openai/second"])).toThrow(
      ToolInputError,
    );
    expect(() => assertVendorIndependence("anthropic/judge", [CLAUDE_SOURCE, "google/second"])).toThrow(
      ToolInputError,
    );
    // An alias is the same vendor as the models it stands for.
    expect(() => assertVendorIndependence("~openai/judge-latest", [CLAUDE_SOURCE, "openai/x"])).toThrow(
      ToolInputError,
    );
    expect(() => assertVendorIndependence("openai/judge", [CLAUDE_SOURCE, "~OpenAI/x-latest"])).toThrow(
      ToolInputError,
    );
    expect(() => assertVendorIndependence("OpenAI/judge", ["openai/second", "google/x"])).toThrow(
      ToolInputError,
    );
  });

  it("takes an answer tagged with the alias its result named", () => {
    const tagged = (source_model: string) =>
      chairman.schema.safeParse({
        question: QUESTION,
        answers: [
          { source_model: CLAUDE_SOURCE, text: CLAUDE_ANSWER },
          { source_model, text: SECOND_ANSWER },
        ],
      }).success;
    expect(tagged(CHAIRMAN_MODEL)).toBe(true);
    expect(tagged("~~openai/x")).toBe(false);
  });

  it("rejects the call before anything is sent", async () => {
    const { sent, context } = harness();
    const answers = [
      { source_model: CLAUDE_SOURCE, text: CLAUDE_ANSWER },
      { source_model: "openai/some-model", text: SECOND_ANSWER },
    ];
    await expect(runChairman({ question: QUESTION, answers }, context)).rejects.toThrow(ToolInputError);
    await expect(
      runChairman(
        { question: QUESTION, answers: [answers[0], answers[0]] as typeof answers, model: SECOND_MODEL },
        context,
      ),
    ).resolves.toBeDefined();
    expect(sent.filter((call) => call.model === CHAIRMAN_MODEL)).toHaveLength(0);
  });
});

describe("the chairman model", () => {
  it("must be on the allowlist, and that is checked first", async () => {
    const { sent, context } = harness();
    const answers = [
      { source_model: CLAUDE_SOURCE, text: CLAUDE_ANSWER },
      { source_model: SECOND_MODEL, text: SECOND_ANSWER },
    ];
    for (const model of ["openai/not-listed", "google/not-listed"]) {
      await expect(runChairman({ question: QUESTION, answers, model }, context)).rejects.toMatchObject({
        code: "model_not_allowed",
      });
    }
    expect(sent).toHaveLength(0);
  });
});

describe("a model the caller names", () => {
  // Regression: the name used to reach the call log (and so every account's
  // `stats`) before it was checked.
  it("is refused before any stage is recorded or anything is sent", async () => {
    const { sent, context } = harness();
    const model = "planted text, not a model";
    const view = newTracker(60_000);
    await expect(
      runIndependentView({ question: QUESTION, model }, context, { tracker: view }),
    ).rejects.toMatchObject({
      code: "model_not_allowed",
    });
    const challengeTracker = newTracker(60_000);
    await expect(
      runChallenge({ material: "INVENTED-MATERIAL", author: "user", model }, context, {
        tracker: challengeTracker,
      }),
    ).rejects.toMatchObject({ code: "model_not_allowed" });
    expect(view.stages).toHaveLength(0);
    expect(challengeTracker.stages).toHaveLength(0);
    expect(sent).toHaveLength(0);
  });

  it("is logged at the start of a call only when it is on the allowlist, and so is the lens", () => {
    const config = parseUserConfig("{}");
    const planted = { question: QUESTION, model: "planted text", lens: "planted lens" };
    for (const tool of [independentView, challenge]) {
      const plan = tool.plan({ ...planted, material: "INVENTED-MATERIAL", author: "user" }, config);
      expect(plan.second_model).toBeNull();
      expect(plan.lens).toBeNull();
    }
    expect(
      chairman.plan({ question: QUESTION, answers: [], model: "planted text" }, config).chairman_model,
    ).toBeNull();
    const fine = independentView.plan({ question: QUESTION, model: SECOND_MODEL, lens: "cfo" }, config);
    expect(fine.second_model).toBe(SECOND_MODEL);
    expect(fine.lens).toBe("cfo");
  });
});

describe("every tool call", () => {
  it("gives its model calls a deadline inside the 60 seconds the strictest client allows", async () => {
    const { modelDeps, trackerFor } = await import("../src/tools/shared.ts");
    const { context } = harness();
    const budget = context.config.time.budget_ms;
    expect(budget).toBeLessThanOrEqual(50_000);
    const before = Date.now();
    const tracker = trackerFor(context, undefined);
    expect(tracker.deadlineAt - tracker.startedAt).toBe(budget);
    expect(tracker.startedAt).toBeGreaterThanOrEqual(before);
    expect(modelDeps(context, 123).deadlineAt).toBe(123);
  });

  it("takes its budget from the configuration", async () => {
    const { trackerFor } = await import("../src/tools/shared.ts");
    const { context } = harness({ time: { budget_ms: 200_000 } });
    const tracker = trackerFor(context, undefined);
    expect(tracker.deadlineAt - tracker.startedAt).toBe(200_000);
  });

  it("takes a budget for one call from the caller, up to the configured most", async () => {
    const { budgetFor, trackerFor } = await import("../src/tools/shared.ts");
    const { config } = harness({ time: { max_budget_ms: 120_000 } }).context;
    expect(budgetFor(config, undefined)).toBe(50_000);
    expect(budgetFor(config, 90)).toBe(90_000);
    expect(budgetFor(config, 200)).toBe(120_000);
    // A caller may also ask for less than the default.
    expect(budgetFor(config, 20)).toBe(20_000);
    // A tracker handed down from a larger call keeps that call's budget.
    const { context } = harness();
    const outer = trackerAt(50_000, 0);
    expect(trackerFor(context, outer, 200)).toBe(outer);
    const own = trackerFor(context, undefined, 200);
    expect(own.deadlineAt - own.startedAt).toBe(200_000);
    // Where the most equals the default, asking for longer changes nothing.
    const closed = harness({ time: { max_budget_ms: 50_000 } }).context.config;
    expect(budgetFor(closed, 200)).toBe(50_000);
  });

  it("fits both calls of a review into one when the caller's budget holds them", async () => {
    // Fifteen seconds are gone when the second model answers. The default budget
    // would defer the chairman (see below); a caller's 200 seconds does not.
    const { sent, context } = harness();
    const result = await runFullReview(
      { question: QUESTION, claude_answer: CLAUDE_ANSWER, time_budget_s: 200 },
      context,
      { tracker: trackerAt(200_000, 15_000) },
    );
    expect(sent.map((call) => call.model)).toEqual([SECOND_MODEL, CHAIRMAN_MODEL]);
    expect(result).toMatchObject({ degraded: false, next_step: null });
  });

  it("uses low effort for the second model and medium for the chairman unless told otherwise", async () => {
    const plain = harness();
    await runIndependentView({ question: QUESTION }, plain.context);
    await runChairman({ question: QUESTION, answers: twoAnswers }, plain.context);
    expect(plain.sent.map((call) => call.body.reasoning)).toEqual([{ effort: "low" }, { effort: "medium" }]);

    const set = harness({ effort: { second: "high", chairman: "xhigh" } });
    await runIndependentView({ question: QUESTION }, set.context);
    await runChairman({ question: QUESTION, answers: twoAnswers }, set.context);
    await runChairman({ question: QUESTION, answers: twoAnswers, effort: "medium" }, set.context);
    expect(set.sent.map((call) => call.body.reasoning)).toEqual([
      { effort: "high" },
      { effort: "xhigh" },
      { effort: "medium" },
    ]);
  });
});

describe("chairman anonymisation", () => {
  const answers = [
    { source_model: CLAUDE_SOURCE, text: CLAUDE_ANSWER },
    { source_model: SECOND_MODEL, text: SECOND_ANSWER },
  ];

  it("relabels the answers A and B and never names a source to the chairman", async () => {
    const { sent, context } = harness();
    await runChairman({ question: QUESTION, answers, context: "INVENTED-CONTEXT" }, context, {
      firstIsA: () => true,
    });
    const prompt = `${sent[0]?.system}\n${sent[0]?.user}`;
    expect(sent[0]?.model).toBe(CHAIRMAN_MODEL);
    expect(prompt).toContain("Answer A");
    expect(prompt).toContain("Answer B");
    expect(prompt).toContain(QUESTION);
    expect(prompt).toContain("INVENTED-CONTEXT");
    for (const hint of ["anthropic", "claude", "google", "gemini", "openai", "source_model"]) {
      expect(prompt.toLowerCase().replace("invented-claude-answer", "")).not.toContain(hint);
    }
    expect(sent[0]?.system).toContain("Do not write a new answer");
  });

  it("returns the mapping for either order, and the order follows the shuffle", async () => {
    const asGiven = harness();
    const first = await runChairman({ question: QUESTION, answers }, asGiven.context, {
      firstIsA: () => true,
    });
    expect(first.mapping).toEqual({ A: CLAUDE_SOURCE, B: SECOND_MODEL });
    expect(asGiven.sent[0]?.user.indexOf(CLAUDE_ANSWER)).toBeLessThan(
      asGiven.sent[0]?.user.indexOf(SECOND_ANSWER) ?? -1,
    );

    const swapped = harness();
    const second = await runChairman({ question: QUESTION, answers }, swapped.context, {
      firstIsA: () => false,
    });
    expect(second.mapping).toEqual({ A: SECOND_MODEL, B: CLAUDE_SOURCE });
    expect(swapped.sent[0]?.user.indexOf(SECOND_ANSWER)).toBeLessThan(
      swapped.sent[0]?.user.indexOf(CLAUDE_ANSWER) ?? -1,
    );
  });

  it("translates the chairman's pick back to a source using the mapping", async () => {
    const pickB = harness();
    expect(
      (await runChairman({ question: QUESTION, answers }, pickB.context, { firstIsA: () => true }))
        .more_reliable_source,
    ).toBe(SECOND_MODEL);
    expect(
      (await runChairman({ question: QUESTION, answers }, pickB.context, { firstIsA: () => false }))
        .more_reliable_source,
    ).toBe(CLAUDE_SOURCE);

    const noPick = harness({}, { [CHAIRMAN_MODEL]: rulingReply("no_clear_difference") });
    expect((await runChairman({ question: QUESTION, answers }, noPick.context)).more_reliable_source).toBe(
      "no_clear_difference",
    );
  });

  it("shuffles by itself when no order is injected", async () => {
    const seen = new Set<string>();
    for (let i = 0; i < 40; i += 1) {
      const { context } = harness();
      seen.add((await runChairman({ question: QUESTION, answers }, context)).mapping.A);
    }
    expect(seen).toEqual(new Set([CLAUDE_SOURCE, SECOND_MODEL]));
  });

  it("does not return the answers themselves", async () => {
    const { context } = harness();
    const result = await runChairman({ question: QUESTION, answers }, context);
    expect(JSON.stringify(result)).not.toContain("INVENTED-CLAUDE-ANSWER");
    expect(JSON.stringify(result)).not.toContain("INVENTED-SECOND-ANSWER");
  });

  it("stops at the tripwire on any answer", async () => {
    const { sent, context } = harness({ denylist: ["sundays"] });
    await expect(runChairman({ question: "plain", answers }, context)).rejects.toThrow(GuardError);
    expect(sent).toHaveLength(0);
  });
});

describe("full_review", () => {
  it("makes two calls in sequence: the second model, then the chairman", async () => {
    const { sent, context } = harness();
    const result = await runFullReview(
      { question: QUESTION, claude_answer: CLAUDE_ANSWER, context: "INVENTED-CONTEXT" },
      context,
      { firstIsA: () => true },
    );
    expect(sent.map((call) => call.model)).toEqual([SECOND_MODEL, CHAIRMAN_MODEL]);
    // The second model answers cold: it never sees the assistant's answer.
    expect(sent[0]?.user).not.toContain(CLAUDE_ANSWER);
    expect(sent[0]?.user).toContain("INVENTED-CONTEXT");
    // The chairman sees the question, the same context and both answers.
    expect(sent[1]?.user).toContain(CLAUDE_ANSWER);
    expect(sent[1]?.user).toContain(SECOND_ANSWER);
    expect(sent[1]?.user).toContain("INVENTED-CONTEXT");
    expect(result.mapping).toEqual({ A: CLAUDE_SOURCE, B: SECOND_MODEL });
    expect(result.chairman?.more_reliable_source).toBe(SECOND_MODEL);
    expect(result.degraded).toBe(false);
    expect(result.second_opinion.response?.answer).toBe(SECOND_ANSWER);
    expect(result.total_cost_usd).toBeCloseTo(0.02);
    expect(typeof result.call_id).toBe("string");
    expect(result.total_latency_ms).toBeGreaterThanOrEqual(0);
  });

  it("always uses the neutral lens, whatever the configuration adds", async () => {
    const { sent, context } = harness({ lenses: { owl: "Think like an owl." } });
    const result = await runFullReview({ question: QUESTION, claude_answer: CLAUDE_ANSWER }, context);
    expect(result.second_opinion.lens).toBe("neutral");
    expect(sent[0]?.system.startsWith(BUILT_IN_LENSES.neutral ?? "missing")).toBe(true);
    // There is no way to ask for another lens.
    await expect(
      runFullReview({ question: QUESTION, claude_answer: CLAUDE_ANSWER, lens: "owl" } as never, context),
    ).resolves.toMatchObject({ second_opinion: { lens: "neutral" } });
  });

  it("applies the effort to both calls", async () => {
    const { sent, context } = harness();
    await runFullReview({ question: QUESTION, claude_answer: CLAUDE_ANSWER, effort: "high" }, context);
    expect(sent.map((call) => call.body.reasoning)).toEqual([{ effort: "high" }, { effort: "high" }]);
  });

  it("does not echo the question or the assistant's answer", async () => {
    const { context } = harness();
    const text = JSON.stringify(
      await runFullReview({ question: QUESTION, claude_answer: CLAUDE_ANSWER }, context),
    );
    expect(text).not.toContain("INVENTED-QUESTION");
    expect(text).not.toContain("INVENTED-CLAUDE-ANSWER");
  });

  it("stops at the tripwire on the assistant's answer before any call", async () => {
    const { sent, context } = harness({ denylist: ["sundays"] });
    await expect(runFullReview({ question: "plain", claude_answer: CLAUDE_ANSWER }, context)).rejects.toThrow(
      GuardError,
    );
    expect(sent).toHaveLength(0);
  });

  it("does not trip on the second model's own words", async () => {
    const { sent, context } = harness({ denylist: ["closed"] });
    await runFullReview({ question: QUESTION, claude_answer: CLAUDE_ANSWER }, context);
    expect(sent).toHaveLength(2);
  });

  it("refuses before any call when the chairman shares a vendor with the second model", async () => {
    const { sent, context } = harness({ models: { second: "openai/gpt-6.2-sol" } });
    await expect(
      runFullReview({ question: QUESTION, claude_answer: CLAUDE_ANSWER }, context),
    ).rejects.toThrow(ToolInputError);
    expect(sent).toHaveLength(0);
  });

  it("gives the chairman the raw text when the second model's reply did not fit the shape", async () => {
    const raw = { unexpected: `INVENTED-RAW-REPLY ${"a long answer in the wrong shape ".repeat(4)}` };
    const { sent, context } = harness({}, { [SECOND_MODEL]: raw });
    const result = await runFullReview({ question: QUESTION, claude_answer: CLAUDE_ANSWER }, context);
    expect(result.second_opinion.parse_failed).toBe(true);
    expect(result.degraded).toBe(false);
    expect(sent.at(-1)?.user).toContain("INVENTED-RAW-REPLY");
  });

  it("does not give the chairman a short reply that did not fit the shape", async () => {
    const { sent, context } = harness({}, { [SECOND_MODEL]: { unexpected: "INVENTED-RAW-REPLY" } });
    const result = await runFullReview({ question: QUESTION, claude_answer: CLAUDE_ANSWER }, context);
    expect(result).toMatchObject({ degraded: true, degraded_reason: "second_opinion_empty", chairman: null });
    expect(sent.every((call) => call.model === SECOND_MODEL)).toBe(true);
  });

  it("keeps time back for the chairman when the budget holds both calls", async () => {
    // A second model that never answers is cut off at budget minus reserve, not at the budget.
    const { context } = harness({ time: { budget_ms: 1_200, chairman_reserve_ms: 400 } });
    const started = Date.now();
    await expect(
      runFullReview(
        { question: QUESTION, claude_answer: CLAUDE_ANSWER },
        { ...context, fetch: neverReplies },
      ),
    ).rejects.toMatchObject({ code: "timeout" });
    const took = Date.now() - started;
    expect(took).toBeGreaterThanOrEqual(750);
    expect(took).toBeLessThan(1_150);
  });

  it("returns the second opinion and defers the chairman when too little time is left for it", async () => {
    const { sent, context } = harness();
    // 15 seconds of a 50-second budget are gone: 35 are left, and the chairman needs 40.
    const tracker = trackerAt(context.config.time.budget_ms, 15_000);
    const result = await runFullReview({ question: QUESTION, claude_answer: CLAUDE_ANSWER }, context, {
      tracker,
    });
    expect(sent.map((call) => call.model)).toEqual([SECOND_MODEL]);
    expect(result).toMatchObject({
      call_id: tracker.callId,
      degraded: true,
      degraded_reason: "chairman_deferred",
      chairman: null,
      chairman_error: null,
      mapping: null,
      total_cost_usd: 0.01,
    });
    expect(result.next_step).toContain("call `chairman`");
    expect(result.second_opinion.response?.answer).toBe(SECOND_ANSWER);

    // The caller finishes the review with one chairman call, carrying both answers itself.
    const ruling = await runChairman(
      {
        question: QUESTION,
        answers: [
          { source_model: CLAUDE_SOURCE, text: CLAUDE_ANSWER },
          { source_model: result.second_opinion.model, text: result.second_opinion.response?.answer ?? "" },
        ],
      },
      context,
    );
    expect(ruling.response).not.toBeNull();
  });

  it("returns the second opinion, with a timeout named, when the chairman runs out of time", async () => {
    const { context } = harness({ time: { budget_ms: 1_000, chairman_reserve_ms: 400 } });
    const slowChairman = {
      ...context,
      fetch: ((input: RequestInfo | URL, init?: RequestInit) =>
        String(init?.body).includes(`"model":"${CHAIRMAN_MODEL}"`)
          ? neverReplies(input, init)
          : context.fetch(input, init)) as typeof fetch,
    };
    const tracker = trackerAt(1_000, 0);
    const result = await runFullReview({ question: QUESTION, claude_answer: CLAUDE_ANSWER }, slowChairman, {
      tracker,
    });
    expect(result).toMatchObject({
      degraded: true,
      degraded_reason: "chairman_failed",
      chairman_error: "timeout",
      chairman: null,
    });
    expect(result.next_step).not.toBeNull();
    expect(result.second_opinion.response?.answer).toBe(SECOND_ANSWER);
    expect(Date.now() - tracker.startedAt).toBeLessThan(1_500);
    expect(tracker.stages.map((stage) => [stage.stage, stage.status, stage.error])).toEqual([
      ["second", "completed", null],
      ["chairman", "timed_out", "timeout"],
    ]);
  });

  it("does not start the chairman once the client has stopped waiting", async () => {
    const { sent, context } = harness();
    const tracker = { ...trackerAt(context.config.time.budget_ms, 0), stopped: () => true };
    await expect(
      runFullReview({ question: QUESTION, claude_answer: CLAUDE_ANSWER }, context, { tracker }),
    ).rejects.toBeInstanceOf(CallStoppedError);
    // The second model's call had already been made, so its cost is on record.
    expect(sent.map((call) => call.model)).toEqual([SECOND_MODEL]);
    expect(tracker.stages).toMatchObject([{ stage: "second", status: "completed", cost_usd: 0.01 }]);
  });
});

describe("stages", () => {
  it("record the model and provider served, time, tokens and cost of each model call", async () => {
    const { context } = harness();
    const tracker = trackerAt(context.config.time.budget_ms, 0);
    await runFullReview({ question: QUESTION, claude_answer: CLAUDE_ANSWER }, context, { tracker });
    expect(tracker.stages).toMatchObject([
      {
        stage: "second",
        model: SECOND_MODEL,
        model_served: SECOND_MODEL,
        provider_served: "Google",
        status: "completed",
        attempts: 1,
        prompt_tokens: 10,
        completion_tokens: 20,
        cost_usd: 0.01,
      },
      { stage: "chairman", model: CHAIRMAN_MODEL, provider_served: "Azure", status: "completed" },
    ]);
    // In sequence: the chairman started after the second model had ended.
    const [second, chairman] = tracker.stages;
    expect(chairman?.started_ms).toBeGreaterThanOrEqual(
      (second?.started_ms ?? 0) + (second?.latency_ms ?? 0),
    );
    expect(JSON.stringify(tracker.stages)).not.toContain("INVENTED");
  });

  it("record a call that ran out of time, and one that failed, with the error's code", async () => {
    const { context } = harness();
    const tracker = trackerAt(300, 0);
    await expect(
      runIndependentView({ question: QUESTION }, { ...context, fetch: neverReplies }, { tracker }),
    ).rejects.toMatchObject({ code: "timeout" });
    expect(tracker.stages).toMatchObject([
      { stage: "second", status: "timed_out", error: "timeout", model_served: null, cost_usd: null },
    ]);
    expect(tracker.stages[0]?.latency_ms).toBeGreaterThanOrEqual(250);

    const failing = trackerAt(context.config.time.budget_ms, 0);
    const refused = (async () => Response.json({ error: { code: 429 } }, { status: 429 })) as typeof fetch;
    await expect(
      runChallenge(
        { material: "INVENTED-DRAFT", author: "user" },
        { ...context, fetch: refused },
        {
          tracker: failing,
        },
      ),
    ).rejects.toMatchObject({ code: "upstream_rate_limited" });
    expect(failing.stages).toMatchObject([{ status: "failed", error: "upstream_rate_limited", attempts: 1 }]);
  });
});

describe("a panel", () => {
  const PANEL = [SECOND_MODEL, FALLBACK_MODEL];

  /** A provider that takes `ms` to answer, so that running in sequence would show in the total. */
  function slowed(context: ReturnType<typeof harness>["context"], ms: number): typeof context {
    return {
      ...context,
      fetch: (async (input: RequestInfo | URL, init?: RequestInit) => {
        await new Promise((resolve) => setTimeout(resolve, ms));
        return context.fetch(input, init);
      }) as typeof fetch,
    };
  }

  it("asks its models at the same time, so it takes as long as the slowest, not the sum", async () => {
    const { sent, context } = harness({}, { [FALLBACK_MODEL]: viewReply });
    const tracker = trackerAt(context.config.time.budget_ms, 0);
    const result = await runIndependentPanel({ question: QUESTION, models: PANEL }, slowed(context, 300), {
      tracker,
    });
    expect(sent.map((call) => call.model).sort()).toEqual([...PANEL].sort());
    expect(result.total_latency_ms).toBeLessThan(550);
    // Both stages started at the start of the call: neither waited for the other.
    expect(tracker.stages).toHaveLength(2);
    for (const stage of tracker.stages) {
      expect(stage.started_ms).toBeLessThan(100);
      expect(stage.latency_ms).toBeGreaterThanOrEqual(250);
    }
    expect(result.panel.map((seat) => [seat.model, seat.status])).toEqual([
      [SECOND_MODEL, "completed"],
      [FALLBACK_MODEL, "completed"],
    ]);
    expect(result.panel.every((seat) => seat.view?.call_id === result.call_id)).toBe(true);
    expect(result.total_cost_usd).toBeCloseTo(0.02);
  });

  it("returns the seats that answered next to one that failed", async () => {
    const { context } = harness({}, { [FALLBACK_MODEL]: viewReply });
    const oneFails = {
      ...context,
      fetch: (async (input: RequestInfo | URL, init?: RequestInit) =>
        String(init?.body).includes(`"model":"${FALLBACK_MODEL}"`)
          ? Response.json({ error: { code: 429 } }, { status: 429 })
          : context.fetch(input, init)) as typeof fetch,
    };
    const result = await runIndependentPanel({ question: QUESTION, models: PANEL }, oneFails);
    expect(result.panel).toMatchObject([
      { model: SECOND_MODEL, status: "completed", error: null },
      { model: FALLBACK_MODEL, status: "failed", error: "upstream_rate_limited", view: null },
    ]);
    expect(result.panel[0]?.view?.response?.answer).toBe(SECOND_ANSWER);
  });

  it("fails as a whole when no seat answered", async () => {
    const { context } = harness();
    await expect(
      runIndependentPanel(
        { question: QUESTION, models: PANEL },
        { ...context, fetch: neverReplies },
        {
          tracker: trackerAt(300, 0),
        },
      ),
    ).rejects.toMatchObject({ code: "timeout" });
  });

  it("is refused before any call when a model is off the allowlist, repeated, or given with `model`", async () => {
    const { sent, context } = harness();
    await expect(
      runIndependentPanel({ question: QUESTION, models: [SECOND_MODEL, "google/not-listed"] }, context),
    ).rejects.toMatchObject({ code: "model_not_allowed" });
    await expect(
      runIndependentPanel({ question: QUESTION, models: [SECOND_MODEL, SECOND_MODEL] }, context),
    ).rejects.toBeInstanceOf(ToolInputError);
    await expect(
      runIndependentPanel({ question: QUESTION, models: PANEL, model: SECOND_MODEL }, context),
    ).rejects.toBeInstanceOf(ToolInputError);
    expect(sent).toHaveLength(0);
  });

  it("stops at the tripwire once, before any seat is asked", async () => {
    const { sent, context } = harness({ denylist: ["bakery"] });
    await expect(runIndependentPanel({ question: QUESTION, models: PANEL }, context)).rejects.toBeInstanceOf(
      GuardError,
    );
    expect(sent).toHaveLength(0);
  });
});

describe("a review that did not happen", () => {
  // What the second model actually sent back in live calls: the right shape, no answer.
  const emptyReply = {
    answer: "Wait - no extra text outside JSON!",
    claims: [],
    weakest_assumption: "",
    opposing_case: "",
    would_change_my_mind: "",
  };

  it("is recognised in an independent view by missing claims or a few stray words", () => {
    expect(independentViewIsEmpty(emptyReply)).toBe(true);
    expect(independentViewIsEmpty({ ...viewReply, claims: [] } as never)).toBe(true);
    expect(independentViewIsEmpty({ ...viewReply, answer: "placeholder" } as never)).toBe(true);
    expect(independentViewIsEmpty(viewReply as never)).toBe(false);
  });

  it("is recognised in a chairman's ruling that has neither agreed points nor disagreements", () => {
    expect(chairmanIsEmpty({ ...rulingReply("A"), agreed_points: [], disagreements: [] } as never)).toBe(
      true,
    );
    expect(chairmanIsEmpty({ ...rulingReply("A"), disagreements: [] } as never)).toBe(false);
    expect(chairmanIsEmpty({ ...rulingReply("A"), agreed_points: [] } as never)).toBe(false);
  });

  it("is recognised in a challenge by missing claims or blank text fields", () => {
    expect(challengeIsEmpty({ ...challengeReply, claims: [] } as never)).toBe(true);
    expect(
      challengeIsEmpty({
        ...challengeReply,
        weakest_assumption: " ",
        opposing_case: "",
        would_change_my_mind: "",
      } as never),
    ).toBe(true);
    expect(challengeIsEmpty(challengeReply as never)).toBe(false);
  });

  it("makes independent_view try the other output mode, then say the answer was empty", async () => {
    const { sent, context } = harness({}, { [SECOND_MODEL]: emptyReply });
    const result = await runIndependentView({ question: QUESTION }, context);
    expect(sent).toHaveLength(2);
    // Google models get the shape in the prompt first, then enforced by the provider.
    expect(sent[0]?.body).not.toHaveProperty("response_format");
    expect(sent[1]?.body).toHaveProperty("response_format");
    expect(result).toMatchObject({
      response: null,
      empty_answer: true,
      parse_failed: false,
      structured_output: "failed",
      attempts: 2,
    });
    // The stray words are dropped, not handed back as if they were an answer.
    expect(JSON.stringify(result)).not.toContain("no extra text");
  });

  it("makes challenge say so too, instead of reporting a verdict", async () => {
    const { context } = harness({}, { [SECOND_MODEL]: { ...challengeReply, verdict: "agree", claims: [] } });
    const result = await runChallenge({ material: "INVENTED-MATERIAL", author: "user" }, context);
    expect(result).toMatchObject({ response: null, empty_answer: true });
  });

  it("stops full_review before the chairman and marks the review degraded", async () => {
    const { sent, context } = harness({}, { [SECOND_MODEL]: emptyReply });
    const result = await runFullReview({ question: QUESTION, claude_answer: CLAUDE_ANSWER }, context);
    expect(sent.map((call) => call.model)).toEqual([SECOND_MODEL, SECOND_MODEL]);
    expect(result).toMatchObject({
      degraded: true,
      degraded_reason: "second_opinion_empty",
      chairman: null,
      chairman_error: null,
      mapping: null,
      total_cost_usd: 0.02,
    });
    expect(result.second_opinion.empty_answer).toBe(true);
  });

  it("returns the second opinion, marked degraded, when the chairman's ruling says nothing", async () => {
    const silent = { ...rulingReply("A"), agreed_points: [], disagreements: [] };
    const { sent, context } = harness({}, { [CHAIRMAN_MODEL]: silent });
    const result = await runFullReview({ question: QUESTION, claude_answer: CLAUDE_ANSWER }, context);
    // The chairman is tried in both output modes before the review is given up.
    expect(sent.map((call) => call.model)).toEqual([SECOND_MODEL, CHAIRMAN_MODEL, CHAIRMAN_MODEL]);
    expect(result).toMatchObject({
      degraded: true,
      degraded_reason: "chairman_failed",
      chairman_error: null,
      mapping: null,
      chairman: { response: null, empty_answer: true },
      total_cost_usd: 0.03,
    });
    expect(result.second_opinion.response?.answer).toBe(SECOND_ANSWER);
  });

  it("returns the second opinion, marked degraded, when the chairman's call fails", async () => {
    const { context } = harness();
    const failing = {
      ...context,
      fetch: (async (input: RequestInfo | URL, init?: RequestInit) =>
        String(init?.body).includes(`"model":"${CHAIRMAN_MODEL}"`)
          ? Response.json({ error: { code: 429 } }, { status: 429 })
          : context.fetch(input, init)) as typeof fetch,
    };
    const result = await runFullReview({ question: QUESTION, claude_answer: CLAUDE_ANSWER }, failing);
    expect(result).toMatchObject({
      degraded: true,
      degraded_reason: "chairman_failed",
      chairman_error: "upstream_rate_limited",
      chairman: null,
    });
    expect(result.second_opinion.response?.answer).toBe(SECOND_ANSWER);
  });
});

describe("confidence", () => {
  it("is a whole number from 0 to 100, so a 0 to 1 fraction is rejected", () => {
    expect(chairmanOutput.safeParse(rulingReply("A")).success).toBe(true);
    expect(chairmanOutput.safeParse({ ...rulingReply("A"), confidence: 0.99 }).success).toBe(false);
    const fractional = { ...viewReply, claims: [{ claim: "x", type: "fact", confidence: 0.6 }] };
    expect(independentViewOutput.safeParse(fractional).success).toBe(false);
  });
});

describe("no model call ever carries tools or an enabled plugin", () => {
  it("holds for every tool", async () => {
    const { sent, context } = harness({}, { [SECOND_MODEL]: viewReply });
    await runIndependentView({ question: QUESTION }, context);
    await runChallenge({ material: CLAUDE_ANSWER, author: "claude" }, context);
    await runFullReview({ question: QUESTION, claude_answer: CLAUDE_ANSWER }, context);
    expect(sent.length).toBeGreaterThanOrEqual(4);
    for (const call of sent) {
      expect(call.body).not.toHaveProperty("tools");
      expect(call.body).not.toHaveProperty("tool_choice");
      expect(call.body).not.toHaveProperty("models");
      const plugins = call.body.plugins as { enabled: boolean }[];
      expect(plugins.every((plugin) => plugin.enabled === false)).toBe(true);
      expect((call.body.provider as { allow_fallbacks: boolean }).allow_fallbacks).toBe(false);
    }
  });
});
