import { env } from "cloudflare:workers";
import { describe, expect, it } from "vitest";
import { parseUserConfig } from "../src/config/schema.ts";
import {
  cancelCall,
  type Ending,
  finishCall,
  isCancelled,
  recordOutcome,
  requestKey,
  rowForChairman,
  rowForChallenge,
  rowForFullReview,
  rowForIndependentView,
  rowForPanel,
  type StartRow,
  startCall,
  tidyLog,
  writeCall,
} from "../src/log.ts";
import { ABANDONED_AFTER_MS, computeStats, percentile, warningsFor } from "../src/stats.ts";
import { type ChairmanResult, CLAUDE_SOURCE } from "../src/tools/chairman.ts";
import type { ChallengeResult } from "../src/tools/challenge.ts";
import type { FullReviewResult } from "../src/tools/full-review.ts";
import type { IndependentViewResult } from "../src/tools/independent-view.ts";
import type { StageRecord } from "../src/tools/stages.ts";
import { migrate } from "./helpers.ts";

// Invented results. Every content field carries a marker that must never reach a row.
const MARK = "INVENTED-CONTENT";
const thresholds = parseUserConfig(undefined).stats;

const COLUMNS = [
  "attempts",
  "author",
  "call_id",
  "chairman_model",
  "chairman_pick",
  "challenge_verdict",
  "cost_usd",
  "effort",
  "failure",
  "latency_ms",
  "lens",
  "n_disagreements",
  "n_fact_disagreements",
  "prompt_version",
  "second_model",
  "timestamp",
  "tool",
  "web_sources",
  "web_unmatched",
];

/** Added when calls began to be logged from start to end. */
const STATUS_COLUMNS = ["budget_ms", "degraded", "error", "finished_at", "request_key", "status"];

/** Added when `low` became an effort: the effort a call ran at, from then on. */
const EFFORT_COLUMNS = ["effort_level"];
// Added for background jobs: a flag, a hash of who started the job, and a time.
const JOB_COLUMNS = ["background", "collected_at", "owner_key"];

const base = {
  model_version_served: "served",
  provider_served: "Provider",
  endpoint: "global" as const,
  effort: "high" as const,
  parse_failed: false,
  empty_answer: false,
  structured_output: "native" as const,
  attempts: 1,
  usage: { prompt_tokens: 1, completion_tokens: 2, reasoning_tokens: 1, cost_usd: 0.05 },
  latency_ms: 1000,
  prompt_version: "9",
};

function view(id = crypto.randomUUID()): IndependentViewResult {
  return {
    ...base,
    call_id: id,
    model: "google/second",
    retention: "safety",
    lens: "neutral",
    response: {
      answer: `${MARK} answer`,
      claims: [{ claim: `${MARK} claim`, type: "fact", confidence: 50 }],
      weakest_assumption: MARK,
      opposing_case: MARK,
      would_change_my_mind: MARK,
    },
  };
}

function challenge(
  verdict: "agree" | "partly_disagree" | "disagree",
  id = crypto.randomUUID(),
): ChallengeResult {
  return {
    ...base,
    call_id: id,
    model: "google/second",
    retention: "safety",
    lens: "cfo",
    author: "user",
    response: {
      verdict,
      claims: [],
      weakest_assumption: MARK,
      opposing_case: MARK,
      would_change_my_mind: MARK,
    },
  };
}

function ruling(
  pick: typeof CLAUDE_SOURCE | "google/second" | "no_clear_difference",
  disagreements: ("fact" | "judgement")[],
  id = crypto.randomUUID(),
): ChairmanResult {
  return {
    ...base,
    call_id: id,
    model: "openai/judge",
    retention: "zdr",
    mapping: { A: CLAUDE_SOURCE, B: "google/second" },
    more_reliable_source: pick,
    response: {
      agreed_points: [MARK],
      disagreements: disagreements.map((type) => ({
        issue: MARK,
        type,
        position_a: MARK,
        position_b: MARK,
        better_supported: "A" as const,
        reason: MARK,
        needs_verification: false,
      })),
      more_reliable_overall: "A",
      confidence: 50,
      open_questions: [MARK],
    },
  };
}

function review(
  pick: typeof CLAUDE_SOURCE | "google/second" | "no_clear_difference",
  disagreements: ("fact" | "judgement")[],
  id = crypto.randomUUID(),
): FullReviewResult {
  const chairman = ruling(pick, disagreements);
  return {
    call_id: id,
    degraded: false,
    degraded_reason: null,
    chairman_error: null,
    chairman,
    second_opinion: view(),
    mapping: chairman.mapping,
    next_step: null,
    total_cost_usd: 0.1,
    total_latency_ms: 2000,
  };
}

describe("call-log rows", () => {
  const rows = [
    rowForIndependentView(view()),
    rowForChallenge(challenge("disagree")),
    rowForChairman(ruling("google/second", ["fact", "judgement"])),
    rowForFullReview(review(CLAUDE_SOURCE, ["fact"])),
  ];

  it("have exactly the metadata columns and nothing else", () => {
    for (const row of rows) {
      expect(Object.keys(row).sort()).toEqual(COLUMNS);
    }
  });

  it("never carry content from the result they were built from", () => {
    for (const row of rows) {
      expect(JSON.stringify(row)).not.toContain(MARK);
    }
  });

  it("hold only short identifiers, numbers and nulls", () => {
    for (const row of rows) {
      for (const value of Object.values(row)) {
        const fine =
          value === null || typeof value === "number" || (typeof value === "string" && value.length <= 64);
        expect(fine).toBe(true);
      }
    }
  });

  it("record what each tool is for", () => {
    const [viewRow, challengeRow, chairmanRow, reviewRow] = rows;
    expect(viewRow).toMatchObject({
      tool: "independent_view",
      second_model: "google/second",
      lens: "neutral",
    });
    expect(challengeRow).toMatchObject({
      tool: "challenge",
      author: "user",
      challenge_verdict: "disagree",
      lens: "cfo",
    });
    expect(chairmanRow).toMatchObject({
      tool: "chairman",
      chairman_model: "openai/judge",
      n_disagreements: 2,
      n_fact_disagreements: 1,
      chairman_pick: "second",
    });
    expect(reviewRow).toMatchObject({
      tool: "full_review",
      second_model: "google/second",
      chairman_model: "openai/judge",
      n_disagreements: 1,
      n_fact_disagreements: 1,
      chairman_pick: "claude",
      cost_usd: 0.1,
      latency_ms: 2000,
    });
  });

  it("record a pick only when exactly one of the two answers is the assistant's", () => {
    const mixedCase = {
      ...ruling("Anthropic/Claude" as typeof CLAUDE_SOURCE, []),
      mapping: { A: "Anthropic/Claude", B: "google/second" },
    };
    expect(rowForChairman(mixedCase).chairman_pick).toBe("claude");
    const noClaude = { ...ruling("google/second", []), mapping: { A: "google/second", B: "example/third" } };
    expect(rowForChairman(noClaude).chairman_pick).toBeNull();
    const bothClaude = { ...ruling(CLAUDE_SOURCE, []), mapping: { A: CLAUDE_SOURCE, B: CLAUDE_SOURCE } };
    expect(rowForChairman(bothClaude).chairman_pick).toBeNull();
    const undecided = {
      ...ruling("no_clear_difference", []),
      mapping: { A: "google/second", B: "example/third" },
    };
    expect(rowForChairman(undecided).chairman_pick).toBe("no_clear_difference");
  });

  it("record why a call produced nothing usable, as an enum and a count", () => {
    expect(rowForIndependentView(view())).toMatchObject({ failure: null, attempts: 1 });
    const empty = { ...view(), response: null, empty_answer: true, attempts: 2 };
    expect(rowForIndependentView(empty)).toMatchObject({ failure: "empty_answer", attempts: 2 });
    const unparsed = { ...challenge("agree"), response: null, parse_failed: true, raw_text: MARK };
    expect(rowForChallenge(unparsed)).toMatchObject({ failure: "parse_failed", challenge_verdict: null });
    expect(JSON.stringify(rowForChallenge(unparsed))).not.toContain(MARK);

    const noSecond: FullReviewResult = {
      ...review(CLAUDE_SOURCE, ["fact"]),
      degraded: true,
      degraded_reason: "second_opinion_empty",
      chairman: null,
      mapping: null,
      second_opinion: empty,
    };
    expect(rowForFullReview(noSecond)).toMatchObject({
      failure: "empty_answer",
      attempts: 2,
      chairman_model: null,
      n_disagreements: null,
      chairman_pick: null,
      prompt_version: "9",
    });
    const noChairman: FullReviewResult = {
      ...noSecond,
      degraded_reason: "chairman_failed",
      chairman_error: "timeout",
      second_opinion: view(),
    };
    expect(rowForFullReview(noChairman)).toMatchObject({ failure: "chairman_failed", attempts: 1 });
  });

  it("leave the ruling columns empty when the chairman's reply could not be read", () => {
    const unreadable = { ...ruling("google/second", []), response: null, more_reliable_source: null };
    expect(rowForChairman(unreadable)).toMatchObject({
      n_disagreements: null,
      n_fact_disagreements: null,
      chairman_pick: null,
    });
  });
});

describe("the log writer", () => {
  it("stores a row that record_outcome can then update", async () => {
    await migrate(env.DB);
    const row = rowForFullReview(review("google/second", ["judgement"]));
    expect(await writeCall(env.DB, row)).toBe(true);
    expect(await recordOutcome(env.DB, row.call_id, true, "useful")).toBe(true);
    const stored = await env.DB.prepare("SELECT * FROM calls WHERE call_id = ?1").bind(row.call_id).first();
    expect(stored).toMatchObject({
      tool: "full_review",
      chairman_pick: "second",
      changed_answer: 1,
      rating: "useful",
    });
    expect(Object.keys(stored ?? {}).sort()).toEqual(
      [...COLUMNS, ...STATUS_COLUMNS, ...EFFORT_COLUMNS, ...JOB_COLUMNS, "changed_answer", "rating"].sort(),
    );
  });

  it("leaves the rating alone when none is given", async () => {
    await migrate(env.DB);
    const row = rowForIndependentView(view());
    await writeCall(env.DB, row);
    await recordOutcome(env.DB, row.call_id, false, undefined);
    const stored = await env.DB.prepare("SELECT changed_answer, rating FROM calls WHERE call_id = ?1")
      .bind(row.call_id)
      .first();
    expect(stored).toEqual({ changed_answer: 0, rating: null });
  });

  it("reports an unknown call_id instead of inventing a row", async () => {
    await migrate(env.DB);
    expect(await recordOutcome(env.DB, crypto.randomUUID(), true, undefined)).toBe(false);
    const count = await env.DB.prepare("SELECT COUNT(*) AS n FROM calls").first<{ n: number }>();
    expect(count?.n).toBe(0);
  });

  it("is backed by a table that itself refuses anything but metadata", async () => {
    await migrate(env.DB);
    const good = rowForChallenge(challenge("agree"));
    const attempts: Record<string, unknown>[] = [
      { ...good, call_id: crypto.randomUUID(), tool: "INVENTED free text" },
      { ...good, call_id: crypto.randomUUID(), challenge_verdict: "INVENTED free text" },
      { ...good, call_id: crypto.randomUUID(), author: "INVENTED free text" },
      { ...good, call_id: crypto.randomUUID(), chairman_pick: "INVENTED free text" },
      { ...good, call_id: crypto.randomUUID(), effort: "INVENTED free text" },
      { ...good, call_id: crypto.randomUUID(), lens: "x".repeat(41) },
      { ...good, call_id: crypto.randomUUID(), second_model: "x".repeat(101) },
      { ...good, call_id: "not-a-uuid" },
      { ...good, call_id: crypto.randomUUID(), n_disagreements: "INVENTED free text" },
      { ...good, call_id: crypto.randomUUID(), failure: "INVENTED free text" },
      { ...good, call_id: crypto.randomUUID(), attempts: "INVENTED free text" },
    ];
    for (const attempt of attempts) {
      expect(await writeCall(env.DB, attempt as never)).toBe(false);
    }
    expect(await writeCall(env.DB, good)).toBe(true);
    expect(await writeCall(env.DB, { ...good, call_id: crypto.randomUUID(), failure: "empty_answer" })).toBe(
      true,
    );
    await env.DB.prepare("DELETE FROM calls WHERE failure IS NOT NULL").run();
    await expect(
      env.DB.prepare("UPDATE calls SET rating = ?1 WHERE call_id = ?2")
        .bind("INVENTED free text", good.call_id)
        .run(),
    ).rejects.toThrow();
    const count = await env.DB.prepare("SELECT COUNT(*) AS n FROM calls").first<{ n: number }>();
    expect(count?.n).toBe(1);
  });

  it("fails quietly, without throwing, when there is no database or no table", async () => {
    const row = rowForIndependentView(view());
    expect(await writeCall(undefined, row)).toBe(false);
    await env.DB.prepare("DROP TABLE IF EXISTS calls").run();
    expect(await writeCall(env.DB, row)).toBe(false);
  });
});

describe("stats", () => {
  it("summarises calls, cost, rulings, verdicts, outcomes and ratings", async () => {
    await migrate(env.DB);
    const reviews = [
      review(CLAUDE_SOURCE, []),
      review("google/second", ["fact"]),
      review("no_clear_difference", ["judgement"]),
    ];
    for (const item of reviews) {
      await writeCall(env.DB, rowForFullReview(item));
    }
    await writeCall(env.DB, rowForChallenge(challenge("agree")));
    await writeCall(env.DB, rowForChallenge(challenge("disagree")));
    await recordOutcome(env.DB, reviews[0]?.call_id ?? "", true, "useful");
    await recordOutcome(env.DB, reviews[1]?.call_id ?? "", false, "noise");

    const stats = await computeStats(env.DB, 30, thresholds);
    expect(stats.total_calls).toBe(5);
    expect(stats.total_cost_usd).toBeCloseTo(0.4);
    expect(stats.tools.full_review).toEqual({
      calls: 3,
      failed: 0,
      cost_usd: expect.closeTo(0.3) as number,
      // Rows from before statuses were recorded read as completed.
      endings: { completed: 3, failed: 0, timed_out: 0, cancelled: 0, abandoned: 0, in_progress: 0 },
      cost_usd_undelivered: 0,
      latency_ms: { p50: 2000, p95: 2000 },
      outcomes_recorded: 2,
      answer_changed: 1,
      ratings: { useful: 1, noise: 1 },
      rulings: {
        total: 3,
        no_material_disagreement: 1,
        picked_claude: 1,
        picked_second: 1,
        no_clear_difference: 1,
      },
    });
    expect(stats.tools.challenge?.verdicts).toEqual({ total: 2, agree: 1 });
    // Too few calls for any warning.
    expect(stats.warnings).toEqual([]);
    expect(JSON.stringify(stats)).not.toContain(MARK);
  });

  it("looks back only as far as asked", async () => {
    await migrate(env.DB);
    const old = {
      ...rowForIndependentView(view()),
      timestamp: new Date(Date.now() - 40 * 86_400_000).toISOString(),
    };
    await writeCall(env.DB, old);
    await writeCall(env.DB, rowForIndependentView(view()));
    expect((await computeStats(env.DB, 30, thresholds)).total_calls).toBe(1);
    expect((await computeStats(env.DB, 60, thresholds)).total_calls).toBe(2);
  });

  it("is empty, not an error, when nothing has been logged", async () => {
    await migrate(env.DB);
    const stats = await computeStats(env.DB, 30, thresholds);
    expect(stats.total_calls).toBe(0);
    expect(stats.tools).toEqual({});
  });
});

function startRow(over: Partial<StartRow> = {}): StartRow {
  return {
    call_id: crypto.randomUUID(),
    tool: "independent_view",
    second_model: "google/second",
    chairman_model: null,
    lens: "neutral",
    effort: "medium",
    prompt_version: "9",
    budget_ms: 50_000,
    request_key: null,
    ...over,
  };
}

function stage(over: Partial<StageRecord> = {}): StageRecord {
  return {
    stage: "second",
    model: "google/second",
    model_served: "google/second-20260101",
    provider_served: "Google",
    status: "completed",
    error: null,
    started_ms: 0,
    latency_ms: 4000,
    attempts: 1,
    prompt_tokens: 100,
    completion_tokens: 400,
    reasoning_tokens: 300,
    cost_usd: 0.02,
    ...over,
  };
}

function ending(over: Partial<Ending> = {}): Ending {
  return {
    status: "completed",
    error: null,
    degraded: null,
    row: null,
    latency_ms: 4000,
    stages: [stage()],
    ...over,
  };
}

async function stored(callId: string): Promise<Record<string, unknown> | null> {
  return env.DB.prepare("SELECT * FROM calls WHERE call_id = ?1").bind(callId).first();
}

describe("the limits on starting a call", () => {
  const since = () => new Date(Date.now() - 600_000);
  const rows = async () =>
    (await env.DB.prepare("SELECT COUNT(*) AS n FROM calls").first<{ n: number }>())?.n;

  it("counts one account's calls in the last hour, whatever kind they are", async () => {
    await migrate(env.DB);
    const limits = { per_hour: 2 };
    const mine = (over: Partial<StartRow> = {}) => startRow({ owner_key: "a".repeat(32), ...over });
    expect(await startCall(env.DB, mine(), limits)).toBe("logged");
    expect(await startCall(env.DB, mine({ background: true }), limits)).toBe("logged");
    expect(await startCall(env.DB, mine(), limits)).toBe("too_many_calls");
    expect(await rows()).toBe(2);
    expect(await startCall(env.DB, startRow({ owner_key: "b".repeat(32) }), limits)).toBe("logged");
    // Older calls no longer count.
    await env.DB.prepare("UPDATE calls SET timestamp = ?1")
      .bind(new Date(Date.now() - 3_700_000).toISOString())
      .run();
    expect(await startCall(env.DB, mine(), limits)).toBe("logged");
  });

  it("counts background calls alone as running jobs", async () => {
    await migrate(env.DB);
    const limits = () => ({ per_hour: 100, running: { max: 1, since: since() } });
    const row = (background: boolean) => startRow({ owner_key: "a".repeat(32), background });
    expect(await startCall(env.DB, row(false), limits())).toBe("logged");
    expect(await startCall(env.DB, row(true), limits())).toBe("logged");
    expect(await startCall(env.DB, row(true), limits())).toBe("too_many_jobs");
  });
});

describe("tidying the log", () => {
  it("deletes calls past the age, with their model calls and job steps, and nothing else", async () => {
    await migrate(env.DB);
    const old = startRow({ owner_key: "a".repeat(32) });
    const recent = startRow({ owner_key: "a".repeat(32) });
    for (const row of [old, recent]) {
      await startCall(env.DB, row);
      await finishCall(env.DB, row.call_id, ending({ stages: [stage()] }));
      await env.DB.prepare(
        "INSERT INTO job_steps (call_id, seq, step, started_at, status) VALUES (?1, 0, 'second', ?2, 'completed')",
      )
        .bind(row.call_id, new Date().toISOString())
        .run();
    }
    const age = (days: number) => new Date(Date.now() - days * 86_400_000).toISOString();
    await env.DB.prepare("UPDATE calls SET timestamp = ?2 WHERE call_id = ?1")
      .bind(old.call_id, age(31))
      .run();
    await env.DB.prepare("UPDATE calls SET timestamp = ?2 WHERE call_id = ?1")
      .bind(recent.call_id, age(29))
      .run();
    await tidyLog(env.DB, 30);
    for (const table of ["calls", "call_stages", "job_steps"]) {
      const { results } = await env.DB.prepare(`SELECT DISTINCT call_id FROM ${table}`).all();
      expect(results, table).toEqual([{ call_id: recent.call_id }]);
    }
  });

  it("leaves the call alone when the log cannot be written", async () => {
    await expect(tidyLog(undefined, 30)).resolves.toBeUndefined();
  });
});

describe("a call logged from start to end", () => {
  it("has a row as soon as it starts, before anything is known about how it ends", async () => {
    await migrate(env.DB);
    const start = startRow({ request_key: await requestKey("4242", 7) });
    expect(await startCall(env.DB, start)).toBe("logged");
    expect(await stored(start.call_id)).toMatchObject({
      status: "started",
      tool: "independent_view",
      second_model: "google/second",
      effort_level: "medium",
      effort: null,
      budget_ms: 50_000,
      latency_ms: null,
      cost_usd: null,
      finished_at: null,
    });
  });

  it("is updated with how it ended, and gets one row per model call", async () => {
    await migrate(env.DB);
    const start = startRow({ tool: "full_review", chairman_model: "openai/chairman" });
    await startCall(env.DB, start);
    const result = review("google/second", ["fact"], start.call_id);
    const stages = [
      stage(),
      stage({
        stage: "chairman",
        model: "openai/chairman",
        provider_served: "Azure",
        started_ms: 4000,
        cost_usd: 0.03,
      }),
    ];
    expect(
      await finishCall(
        env.DB,
        start.call_id,
        ending({ row: rowForFullReview(result), latency_ms: 8000, stages }),
      ),
    ).toBe(true);
    expect(await stored(start.call_id)).toMatchObject({
      status: "completed",
      error: null,
      latency_ms: 8000,
      chairman_pick: "second",
      n_fact_disagreements: 1,
    });
    const rows = await env.DB.prepare("SELECT * FROM call_stages WHERE call_id = ?1 ORDER BY seq")
      .bind(start.call_id)
      .all();
    expect(rows.results).toMatchObject([
      {
        seq: 0,
        stage: "second",
        model: "google/second",
        model_served: "google/second-20260101",
        provider_served: "Google",
        status: "completed",
        started_ms: 0,
        latency_ms: 4000,
        prompt_tokens: 100,
        completion_tokens: 400,
        reasoning_tokens: 300,
        cost_usd: 0.02,
      },
      { seq: 1, stage: "chairman", model: "openai/chairman", provider_served: "Azure", started_ms: 4000 },
    ]);
    expect(JSON.stringify([await stored(start.call_id), rows.results])).not.toContain(MARK);
  });

  it("records a timeout with what the earlier stages cost, though the call has no result", async () => {
    await migrate(env.DB);
    const start = startRow();
    await startCall(env.DB, start);
    await finishCall(
      env.DB,
      start.call_id,
      ending({
        status: "timed_out",
        error: "timeout",
        latency_ms: 50_000,
        stages: [
          stage({
            status: "timed_out",
            error: "timeout",
            latency_ms: 50_000,
            cost_usd: null,
            model_served: null,
          }),
        ],
      }),
    );
    expect(await stored(start.call_id)).toMatchObject({
      status: "timed_out",
      error: "timeout",
      latency_ms: 50_000,
      cost_usd: null,
      second_model: "google/second",
    });
  });

  it("is marked cancelled by a cancel message that names its request, and stays so", async () => {
    await migrate(env.DB);
    const key = await requestKey("4242", 7);
    const start = startRow({ request_key: key });
    const other = startRow({ request_key: await requestKey("4242", 8) });
    await startCall(env.DB, start);
    await startCall(env.DB, other);

    // Another caller's request with the same ID, or an ID nobody used, matches nothing.
    expect(await cancelCall(env.DB, await requestKey("777", 7))).toBe(false);
    expect(await cancelCall(env.DB, await requestKey("4242", "7"))).toBe(false);
    expect(await cancelCall(env.DB, null)).toBe(false);
    expect(await isCancelled(env.DB, start.call_id)).toBe(false);

    expect(await cancelCall(env.DB, key)).toBe(true);
    expect(await isCancelled(env.DB, start.call_id)).toBe(true);
    expect(await isCancelled(env.DB, other.call_id)).toBe(false);

    // The model call that was already running finishes: its cost is recorded, the status is kept.
    await finishCall(env.DB, start.call_id, ending({ status: "abandoned" }));
    expect(await stored(start.call_id)).toMatchObject({
      status: "cancelled",
      cost_usd: 0.02,
      latency_ms: 4000,
    });
    // A call that has ended cannot be cancelled afterwards.
    await finishCall(env.DB, other.call_id, ending());
    expect(await cancelCall(env.DB, other.request_key)).toBe(false);
    expect(await stored(other.call_id)).toMatchObject({ status: "completed" });
  });

  it("stores the request key as a hash, never the request ID itself", async () => {
    const key = await requestKey("4242", "INVENTED-request-id");
    expect(key).toMatch(/^[0-9a-f]{32}$/);
    expect(await requestKey("4242", "INVENTED-request-id")).toBe(key);
    expect(await requestKey(undefined, 1)).toBeNull();
    expect(await requestKey("4242", { not: "an id" })).toBeNull();
  });

  it("is backed by columns and a table that refuse anything but metadata", async () => {
    await migrate(env.DB);
    const start = startRow();
    await startCall(env.DB, start);
    const set = (column: string, value: unknown) =>
      env.DB.prepare(`UPDATE calls SET ${column} = ?1 WHERE call_id = ?2`).bind(value, start.call_id).run();
    await expect(set("status", "INVENTED free text")).rejects.toThrow();
    await expect(set("error", "INVENTED free text")).rejects.toThrow();
    await expect(set("error", "x".repeat(41))).rejects.toThrow();
    await expect(set("degraded", "INVENTED free text")).rejects.toThrow();
    await expect(set("request_key", "INVENTED free text")).rejects.toThrow();
    await expect(set("budget_ms", "INVENTED free text")).rejects.toThrow();
    await expect(set("finished_at", "x".repeat(31))).rejects.toThrow();
    await expect(set("effort_level", "INVENTED free text")).rejects.toThrow();
    await expect(set("web_sources", "INVENTED https://example.invalid/page")).rejects.toThrow();
    await expect(set("web_unmatched", -1)).rejects.toThrow();
    await set("web_sources", 5);
    await set("effort_level", "low");
    await set("error", "upstream_rate_limited");

    for (const bad of [
      stage({ stage: "INVENTED free text" as never }),
      stage({ status: "INVENTED free text" as never }),
      stage({ error: "INVENTED free text" as never }),
      stage({ model: "x".repeat(101) }),
      stage({ provider_served: "x".repeat(41) }),
      stage({ prompt_tokens: "INVENTED free text" as never }),
    ]) {
      expect(await finishCall(env.DB, start.call_id, ending({ stages: [bad] }))).toBe(false);
    }
    const count = await env.DB.prepare("SELECT COUNT(*) AS n FROM call_stages").first<{ n: number }>();
    expect(count?.n).toBe(0);
    // The refused stage took the whole write with it: the call is still as it was.
    expect(await stored(start.call_id)).toMatchObject({ status: "started" });
  });

  it("fails quietly when there is no database, no table or no such call", async () => {
    expect(await startCall(undefined, startRow())).toBe("not_logged");
    expect(await finishCall(undefined, crypto.randomUUID(), ending())).toBe(false);
    expect(await isCancelled(undefined, crypto.randomUUID())).toBe(false);
    await migrate(env.DB);
    expect(await finishCall(env.DB, crypto.randomUUID(), ending({ stages: [] }))).toBe(false);
    await env.DB.prepare("DROP TABLE IF EXISTS calls").run();
    expect(await startCall(env.DB, startRow())).toBe("not_logged");
    expect(await cancelCall(env.DB, await requestKey("4242", 1))).toBe(false);
  });

  it("logs a panel as one call that names no single model", () => {
    const first = view();
    const row = rowForPanel({
      call_id: first.call_id,
      lens: "neutral",
      effort: "medium",
      prompt_version: "9",
      panel: [
        { model: "google/second", status: "completed", error: null, view: first },
        { model: "openai/other", status: "timed_out", error: "timeout", view: null },
      ],
      total_cost_usd: 0.05,
      total_latency_ms: 3000,
    });
    expect(row).toMatchObject({
      tool: "independent_view",
      second_model: null,
      cost_usd: 0.05,
      latency_ms: 3000,
      failure: null,
      attempts: 1,
    });
    expect(Object.keys(row).sort()).toEqual(COLUMNS);
    expect(JSON.stringify(row)).not.toContain(MARK);
  });
});

describe("stats on how calls ended", () => {
  /** Starts a call and ends it. `minutesAgo` moves its start back in time. */
  async function logged(over: Partial<StartRow>, end: Partial<Ending> | null, minutesAgo = 0): Promise<void> {
    const start = startRow(over);
    await startCall(env.DB, start);
    if (minutesAgo > 0) {
      await env.DB.prepare("UPDATE calls SET timestamp = ?1 WHERE call_id = ?2")
        .bind(new Date(Date.now() - minutesAgo * 60_000).toISOString(), start.call_id)
        .run();
    }
    if (end !== null) {
      await finishCall(env.DB, start.call_id, ending(end));
    }
  }

  it("counts timeouts, cancelled and abandoned calls separately, with what the unheard ones cost", async () => {
    await migrate(env.DB);
    await logged({}, { latency_ms: 4000 });
    await logged({}, { latency_ms: 6000 });
    await logged({}, { status: "failed", error: "upstream_rate_limited", latency_ms: 500, stages: [] });
    await logged(
      {},
      {
        status: "timed_out",
        error: "timeout",
        latency_ms: 50_000,
        stages: [stage({ status: "timed_out", error: "timeout", latency_ms: 50_000, cost_usd: null })],
      },
    );
    // The result was ready after the client had gone: paid for, delivered to nobody.
    await logged(
      {},
      { status: "abandoned", latency_ms: 45_000, stages: [stage({ latency_ms: 45_000, cost_usd: 0.07 })] },
    );
    // Cancelled by message while its model call ran.
    const key = await requestKey("4242", 99);
    const cancelled = startRow({ request_key: key });
    await startCall(env.DB, cancelled);
    await cancelCall(env.DB, key);
    await finishCall(
      env.DB,
      cancelled.call_id,
      ending({ latency_ms: 30_000, stages: [stage({ latency_ms: 30_000, cost_usd: 0.04 })] }),
    );
    // Dropped before it could record its end, long ago; and one that has only just started.
    await logged({}, null, ABANDONED_AFTER_MS / 60_000 + 1);
    await logged({}, null);

    const stats = await computeStats(env.DB, 30, thresholds);
    const tool = stats.tools.independent_view;
    expect(tool?.calls).toBe(8);
    expect(tool?.endings).toEqual({
      completed: 2,
      failed: 1,
      timed_out: 1,
      cancelled: 1,
      abandoned: 2,
      in_progress: 1,
    });
    expect(tool?.cost_usd).toBeCloseTo(0.02 + 0.02 + 0.07 + 0.04);
    expect(tool?.cost_usd_undelivered).toBeCloseTo(0.11);
    expect(stats).toMatchObject({
      total_calls: 8,
      total_timed_out: 1,
      total_cancelled: 1,
      total_abandoned: 2,
    });
    expect(stats.total_cost_usd_undelivered).toBeCloseTo(0.11);
    // Six calls ended on the server: 500, 4000, 6000, 30000, 45000 and 50000 ms.
    expect(tool?.latency_ms).toEqual({ p50: 6000, p95: 50_000 });
  });

  it("reports p50 and p95 latency, cost, timeouts and the reasoning share per model", async () => {
    await migrate(env.DB);
    for (const ms of [1000, 2000, 3000, 4000]) {
      await logged({}, { stages: [stage({ latency_ms: ms })] });
    }
    await logged(
      { tool: "full_review" },
      {
        stages: [
          stage({ latency_ms: 5000, attempts: 2 }),
          stage({
            stage: "chairman",
            model: "openai/chairman",
            latency_ms: 9000,
            reasoning_tokens: 100,
            cost_usd: 0.05,
          }),
        ],
      },
    );
    await logged(
      { tool: "chairman" },
      {
        status: "timed_out",
        error: "timeout",
        stages: [
          stage({
            stage: "chairman",
            model: "openai/chairman",
            status: "timed_out",
            error: "timeout",
            latency_ms: 50_000,
            attempts: null,
            completion_tokens: null,
            reasoning_tokens: null,
            cost_usd: null,
          }),
        ],
      },
    );

    const { models } = await computeStats(env.DB, 30, thresholds);
    expect(Object.keys(models)).toEqual(["google/second", "openai/chairman"]);
    expect(models["google/second"]).toMatchObject({
      calls: 5,
      failed: 0,
      timed_out: 0,
      latency_ms: { p50: 3000, p95: 5000 },
      reasoning_share: 0.75,
      attempts_per_call: 1.2,
    });
    expect(models["google/second"]?.cost_usd).toBeCloseTo(0.1);
    expect(models["openai/chairman"]).toMatchObject({
      calls: 2,
      timed_out: 1,
      latency_ms: { p50: 9000, p95: 50_000 },
      reasoning_share: 0.25,
      attempts_per_call: 1,
    });
  });

  it("takes a percentile by nearest rank", () => {
    expect(percentile([], 0.5)).toBeNull();
    expect(percentile([7], 0.95)).toBe(7);
    expect(percentile([4, 1, 3, 2], 0.5)).toBe(2);
    expect(percentile([4, 1, 3, 2], 0.95)).toBe(4);
    const hundred = Array.from({ length: 100 }, (_, index) => index + 1);
    expect(percentile(hundred, 0.5)).toBe(50);
    expect(percentile(hundred, 0.95)).toBe(95);
  });

  it("warns when more than one call in ten ran out of time, or was left unheard", () => {
    const row = {
      tool: "full_review",
      calls: 40,
      cost_usd: 1,
      ruled: 0,
      no_disagreement: 0,
      pick_claude: 0,
      pick_second: 0,
      pick_none: 0,
      verdicts: 0,
      verdict_agree: 0,
      outcomes: 30,
      changed: 10,
      useful: 5,
      noise: 0,
      failed: 0,
      completed: 30,
    };
    expect(warningsFor({ ...row, timed_out: 4 }, thresholds)).toEqual([]);
    expect(warningsFor({ ...row, timed_out: 5 }, thresholds).join(" ")).toMatch(/5 of 40 .* ran out of time/);
    expect(warningsFor({ ...row, cancelled: 2, abandoned: 3 }, thresholds).join(" ")).toMatch(
      /5 of 40 .* cancelled or abandoned/,
    );
  });
});

describe("stats warnings", () => {
  const quiet = {
    tool: "full_review",
    calls: 30,
    cost_usd: 3,
    ruled: 30,
    no_disagreement: 10,
    pick_claude: 12,
    pick_second: 12,
    pick_none: 6,
    verdicts: 0,
    verdict_agree: 0,
    outcomes: 30,
    changed: 10,
    useful: 3,
    noise: 0,
    failed: 0,
  };

  it("stay silent below the minimum number of calls, however bad the numbers", () => {
    const bad = {
      ...quiet,
      calls: 29,
      no_disagreement: 29,
      ruled: 29,
      changed: 0,
      useful: 0,
      pick_claude: 29,
      pick_second: 0,
    };
    expect(warningsFor(bad, thresholds)).toEqual([]);
  });

  it("flag a tool when more than one call in ten produced nothing usable", () => {
    expect(warningsFor({ ...quiet, failed: 3 }, thresholds)).toHaveLength(0);
    const warnings = warningsFor({ ...quiet, failed: 4 }, thresholds);
    expect(warnings).toHaveLength(1);
    expect(warnings[0]).toContain("4 of 30 full_review calls produced nothing usable");
  });

  it("stay silent when the numbers are healthy", () => {
    expect(warningsFor(quiet, thresholds)).toEqual([]);
  });

  it("flag full_review when over 60% of reviews find no material disagreement", () => {
    expect(warningsFor({ ...quiet, no_disagreement: 18 }, thresholds)).toEqual([]);
    const warnings = warningsFor({ ...quiet, no_disagreement: 19 }, thresholds);
    expect(warnings).toHaveLength(1);
    expect(warnings[0]).toContain("adding little");
    expect(warnings[0]).toContain("rubber-stamping from real agreement");
  });

  it("flag the chairman when it picks the same side in over 85% of reviews", () => {
    expect(warningsFor({ ...quiet, pick_claude: 25, pick_second: 3, pick_none: 2 }, thresholds)).toEqual([]);
    const warnings = warningsFor({ ...quiet, pick_claude: 2, pick_second: 26, pick_none: 2 }, thresholds);
    expect(warnings).toHaveLength(1);
    expect(warnings[0]).toContain("the second model");
    expect(warnings[0]).toContain("Try another chairman");
  });

  it("flag challenge when over 60% of verdicts are agree", () => {
    const row = { ...quiet, tool: "challenge", ruled: 0, verdicts: 30, verdict_agree: 19 };
    expect(warningsFor(row, thresholds)[0]).toContain("rubber-stamping");
    expect(warningsFor({ ...row, verdict_agree: 18 }, thresholds)).toEqual([]);
  });

  it("flag a tool that changes under 10% of answers and has no useful rating", () => {
    const warnings = warningsFor({ ...quiet, changed: 2, useful: 0 }, thresholds);
    expect(warnings).toHaveLength(1);
    expect(warnings[0]).toContain("not earning its cost");
    expect(warningsFor({ ...quiet, changed: 2, useful: 1 }, thresholds)).toEqual([]);
    expect(warningsFor({ ...quiet, changed: 3, useful: 0 }, thresholds)).toEqual([]);
  });

  it("measure the changed share against recorded outcomes, not all calls", () => {
    // 20 outcomes recorded, 2 changed: exactly 10%, so no warning, though it is under 10% of all 30 calls.
    expect(warningsFor({ ...quiet, outcomes: 20, changed: 2, useful: 0 }, thresholds)).toEqual([]);
    expect(warningsFor({ ...quiet, outcomes: 20, changed: 1, useful: 0 }, thresholds)[0]).toContain(
      "not earning",
    );
  });

  it("say so, instead of guessing, when too few outcomes were recorded", () => {
    for (const outcomes of [0, 14]) {
      const warnings = warningsFor({ ...quiet, outcomes, changed: 0, useful: 0 }, thresholds);
      expect(warnings).toHaveLength(1);
      expect(warnings[0]).toContain("too little to say");
      expect(warnings[0]).not.toContain("not earning");
    }
  });

  it("use configured thresholds", () => {
    const strict = { ...thresholds, min_calls: 5, no_disagreement_share: 0.2 };
    expect(warningsFor({ ...quiet, calls: 5, ruled: 5, no_disagreement: 2 }, strict)).toHaveLength(1);
  });
});
