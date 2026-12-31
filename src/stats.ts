// Whether the reviews are earning their cost: counts and shares from the call
// log, with plain warnings once a tool has enough calls to judge.
//
// Everything here is computed from metadata columns. No content exists to read.

import { DEFAULT_JOBS } from "./config/defaults.ts";
import type { UserConfig } from "./config/schema.ts";

type Thresholds = UserConfig["stats"];

interface ToolRow {
  tool: string;
  calls: number;
  cost_usd: number | null;
  ruled: number;
  no_disagreement: number;
  pick_claude: number;
  pick_second: number;
  pick_none: number;
  verdicts: number;
  verdict_agree: number;
  outcomes: number;
  changed: number;
  useful: number;
  noise: number;
  failed: number;
  /** How the calls ended. Optional so that a row built without them reads as all completed. */
  completed?: number;
  errored?: number;
  timed_out?: number;
  cancelled?: number;
  abandoned?: number;
  in_progress?: number;
  cost_undelivered?: number | null;
}

/** Median and 95th percentile, in milliseconds, of the calls that ended on the server. Null when none did. */
export interface Latency {
  readonly p50: number | null;
  readonly p95: number | null;
}

/** How calls ended. The six counts add up to `calls`. */
export interface Endings {
  /** A result went back. It may still have held nothing usable: see `failed`. */
  readonly completed: number;
  /** Ended with an error other than running out of time. */
  readonly failed: number;
  /** The server's deadline cut the call short. */
  readonly timed_out: number;
  /** The client sent a cancel message. */
  readonly cancelled: number;
  /** The client stopped waiting without a cancel message, or the request was dropped before it could record its end. */
  readonly abandoned: number;
  /** Started within the last few minutes and not ended yet. */
  readonly in_progress: number;
}

/** One model's calls, across every tool that used it. */
export interface ModelStats {
  readonly calls: number;
  readonly failed: number;
  readonly timed_out: number;
  readonly cost_usd: number;
  readonly latency_ms: Latency;
  /** Share of the output tokens that were reasoning, from 0 to 1. Null when no token counts came back. */
  readonly reasoning_share: number | null;
  /** Model calls made per stage on average: above 1 means replies were retried. */
  readonly attempts_per_call: number | null;
}

export interface ToolStats {
  readonly calls: number;
  /** Calls that produced nothing usable: an empty or unreadable reply, or a failed chairman. */
  readonly failed: number;
  readonly cost_usd: number;
  readonly endings: Endings;
  /** Spent on calls that were cancelled or abandoned: paid for, and delivered to nobody. Part of `cost_usd`. */
  readonly cost_usd_undelivered: number;
  readonly latency_ms: Latency;
  /** Calls for which an outcome was recorded, and how many of those changed the answer. */
  readonly outcomes_recorded: number;
  readonly answer_changed: number;
  readonly ratings: { readonly useful: number; readonly noise: number };
  /** Reviews with a chairman's ruling: how many found no material disagreement, and who was picked. */
  readonly rulings?: {
    readonly total: number;
    readonly no_material_disagreement: number;
    readonly picked_claude: number;
    readonly picked_second: number;
    readonly no_clear_difference: number;
  };
  /** Challenges with a verdict, and how many of those agreed. */
  readonly verdicts?: { readonly total: number; readonly agree: number };
}

/** One step of background jobs, across every job in the period. */
export interface StepStats {
  readonly count: number;
  /** Started and never ended: the job was stopped while this step ran. */
  readonly lost: number;
  readonly failed: number;
  /** Elapsed time of the steps that ended. A Worker cannot read its own CPU time. */
  readonly wall_ms: Latency;
}

/** Calls made with `background`. They are also counted in `tools` and the totals. */
export interface BackgroundStats {
  readonly jobs: number;
  /** The result was handed to its caller. */
  readonly collected: number;
  /** The job ended and nobody collected the result before it expired. Counted as abandoned above. */
  readonly uncollected: number;
  /**
   * The job stopped before it finished: its memory was gone, or it never
   * recorded an end. Counted as failed above. The platform gives no reason
   * when it stops a job, so this count and `steps` are the trace of one.
   */
  readonly lost: number;
  readonly in_progress: number;
  readonly steps: Readonly<Record<string, StepStats>>;
}

export interface Stats {
  readonly days: number;
  readonly since: string;
  readonly total_calls: number;
  readonly total_cost_usd: number;
  readonly total_timed_out: number;
  readonly total_cancelled: number;
  readonly total_abandoned: number;
  readonly total_cost_usd_undelivered: number;
  readonly tools: Readonly<Record<string, ToolStats>>;
  /** Per model, from the stage rows. Empty for calls logged before stages were recorded. */
  readonly models: Readonly<Record<string, ModelStats>>;
  readonly background: BackgroundStats;
  readonly warnings: readonly string[];
  readonly note: string;
}

/**
 * How long a row may stay at "started" before it is read as abandoned: longer
 * than the largest budget plus the time the runtime gives a request to finish
 * after its client has gone. Nothing is written; the row is only read that way.
 */
export const ABANDONED_AFTER_MS = 5 * 60 * 1000;

/**
 * How long past its budget a background job's row may stay at "started"
 * before it is read as lost. A job writes its end within its budget; one that
 * has not was stopped without the chance to.
 */
export const JOB_LOST_AFTER_MS = 2 * 60 * 1000;

// ?1 is the start of the period, ?2 the time before which a row still at
// "started" counts as abandoned, ?3 the time before which a background job
// still at "started" counts as lost, which is read as failed. A row from
// before statuses were recorded has none and is read as completed.
const ENDED = `CASE
  WHEN status IS NULL THEN 'completed'
  WHEN status = 'started' AND background = 1 AND timestamp < ?3 THEN 'failed'
  WHEN status = 'started' AND background = 1 THEN 'in_progress'
  WHEN status = 'started' AND timestamp < ?2 THEN 'abandoned'
  WHEN status = 'started' THEN 'in_progress'
  ELSE status END`;

const QUERY = `
SELECT
  tool,
  COUNT(*) AS calls,
  SUM(cost_usd) AS cost_usd,
  SUM(CASE WHEN n_disagreements IS NOT NULL THEN 1 ELSE 0 END) AS ruled,
  SUM(CASE WHEN n_disagreements = 0 THEN 1 ELSE 0 END) AS no_disagreement,
  SUM(CASE WHEN chairman_pick = 'claude' THEN 1 ELSE 0 END) AS pick_claude,
  SUM(CASE WHEN chairman_pick = 'second' THEN 1 ELSE 0 END) AS pick_second,
  SUM(CASE WHEN chairman_pick = 'no_clear_difference' THEN 1 ELSE 0 END) AS pick_none,
  SUM(CASE WHEN challenge_verdict IS NOT NULL THEN 1 ELSE 0 END) AS verdicts,
  SUM(CASE WHEN challenge_verdict = 'agree' THEN 1 ELSE 0 END) AS verdict_agree,
  SUM(CASE WHEN changed_answer IS NOT NULL THEN 1 ELSE 0 END) AS outcomes,
  SUM(CASE WHEN changed_answer = 1 THEN 1 ELSE 0 END) AS changed,
  SUM(CASE WHEN rating = 'useful' THEN 1 ELSE 0 END) AS useful,
  SUM(CASE WHEN rating = 'noise' THEN 1 ELSE 0 END) AS noise,
  SUM(CASE WHEN failure IS NOT NULL THEN 1 ELSE 0 END) AS failed,
  SUM(CASE WHEN ${ENDED} = 'completed' THEN 1 ELSE 0 END) AS completed,
  SUM(CASE WHEN ${ENDED} = 'failed' THEN 1 ELSE 0 END) AS errored,
  SUM(CASE WHEN ${ENDED} = 'timed_out' THEN 1 ELSE 0 END) AS timed_out,
  SUM(CASE WHEN ${ENDED} = 'cancelled' THEN 1 ELSE 0 END) AS cancelled,
  SUM(CASE WHEN ${ENDED} = 'abandoned' THEN 1 ELSE 0 END) AS abandoned,
  SUM(CASE WHEN ${ENDED} = 'in_progress' THEN 1 ELSE 0 END) AS in_progress,
  SUM(CASE WHEN ${ENDED} IN ('cancelled', 'abandoned') THEN cost_usd END) AS cost_undelivered
FROM calls
WHERE timestamp >= ?1
GROUP BY tool
ORDER BY tool`;

const TOOL_LATENCY =
  "SELECT tool AS name, latency_ms FROM calls WHERE timestamp >= ?1 AND latency_ms IS NOT NULL";

const STAGES = `
SELECT s.model AS name, s.status, s.latency_ms, s.attempts, s.completion_tokens, s.reasoning_tokens, s.cost_usd
FROM call_stages s JOIN calls c ON c.call_id = s.call_id
WHERE c.timestamp >= ?1`;

const JOBS = `
SELECT
  COUNT(*) AS jobs,
  SUM(CASE WHEN collected_at IS NOT NULL THEN 1 ELSE 0 END) AS collected,
  SUM(CASE WHEN status = 'abandoned' THEN 1 ELSE 0 END) AS uncollected,
  SUM(CASE WHEN error = 'job_lost' OR (status = 'started' AND timestamp < ?2) THEN 1 ELSE 0 END) AS lost,
  SUM(CASE WHEN status = 'started' AND timestamp >= ?2 THEN 1 ELSE 0 END) AS in_progress
FROM calls
WHERE timestamp >= ?1 AND background = 1`;

// A step still at "started" in a job old enough to be lost is read as lost.
const JOB_STEPS = `
SELECT s.step AS name,
  CASE WHEN s.status = 'started' AND c.timestamp < ?2 THEN 'lost' ELSE s.status END AS status,
  s.wall_ms
FROM job_steps s JOIN calls c ON c.call_id = s.call_id
WHERE c.timestamp >= ?1`;

interface JobsRow {
  jobs: number;
  collected: number | null;
  uncollected: number | null;
  lost: number | null;
  in_progress: number | null;
}

interface StepRow {
  name: string;
  status: string;
  wall_ms: number | null;
}

interface StageRow {
  name: string;
  status: string;
  latency_ms: number;
  attempts: number | null;
  completion_tokens: number | null;
  reasoning_tokens: number | null;
  cost_usd: number | null;
}

/** The value at a percentile by nearest rank: the smallest value with at least that share at or below it. */
export function percentile(values: readonly number[], share: number): number | null {
  if (values.length === 0) {
    return null;
  }
  const sorted = [...values].sort((a, b) => a - b);
  return sorted[Math.max(0, Math.ceil(share * sorted.length) - 1)] ?? null;
}

function latencyOf(values: readonly number[]): Latency {
  return { p50: percentile(values, 0.5), p95: percentile(values, 0.95) };
}

function byName<T extends { name: string }>(rows: readonly T[]): Map<string, T[]> {
  const groups = new Map<string, T[]>();
  for (const row of rows) {
    const group = groups.get(row.name);
    if (group === undefined) {
      groups.set(row.name, [row]);
    } else {
      group.push(row);
    }
  }
  return groups;
}

function modelStats(rows: readonly StageRow[]): ModelStats {
  const sum = (pick: (row: StageRow) => number | null): number =>
    rows.reduce((total, row) => total + (pick(row) ?? 0), 0);
  const completion = sum((row) => row.completion_tokens);
  const counted = rows.filter((row) => row.attempts !== null);
  return {
    calls: rows.length,
    failed: rows.filter((row) => row.status === "failed").length,
    timed_out: rows.filter((row) => row.status === "timed_out").length,
    cost_usd: sum((row) => row.cost_usd),
    latency_ms: latencyOf(rows.map((row) => row.latency_ms)),
    reasoning_share: completion === 0 ? null : sum((row) => row.reasoning_tokens) / completion,
    attempts_per_call: counted.length === 0 ? null : sum((row) => row.attempts) / counted.length,
  };
}

function backgroundStats(row: JobsRow | null, steps: readonly StepRow[]): BackgroundStats {
  const byStep: Record<string, StepStats> = {};
  for (const [name, rows] of [...byName(steps)].sort(([a], [b]) => a.localeCompare(b))) {
    byStep[name] = {
      count: rows.length,
      lost: rows.filter((item) => item.status === "lost").length,
      failed: rows.filter((item) => item.status === "failed" || item.status === "timed_out").length,
      wall_ms: latencyOf(rows.flatMap((item) => (item.wall_ms === null ? [] : [item.wall_ms]))),
    };
  }
  return {
    jobs: row?.jobs ?? 0,
    collected: row?.collected ?? 0,
    uncollected: row?.uncollected ?? 0,
    lost: row?.lost ?? 0,
    in_progress: row?.in_progress ?? 0,
    steps: byStep,
  };
}

/** The warning for jobs that stopped before finishing. Pure, so it can be tested without a database. */
export function lostJobsWarning(background: BackgroundStats): string | null {
  if (background.lost === 0) {
    return null;
  }
  const where = Object.entries(background.steps)
    .filter(([, step]) => step.lost > 0)
    .map(([name, step]) => `${name} ${step.lost}`)
    .join(", ");
  return (
    `${background.lost} of ${background.jobs} background jobs stopped before finishing` +
    (where === "" ? "" : ` (steps left unfinished: ${where})`) +
    ". The platform gives no reason when it stops a job. Check this Worker's errors and its " +
    '"Exceeded CPU Time Limits" count in the Cloudflare dashboard for the same times.'
  );
}

function percent(share: number): string {
  return `${Math.round(share * 100)}%`;
}

/** The warnings for one tool. Pure, so the thresholds can be tested without a database. */
export function warningsFor(row: ToolRow, thresholds: Thresholds): string[] {
  const warnings: string[] = [];
  if (row.calls < thresholds.min_calls) {
    return warnings;
  }
  const timedOut = row.timed_out ?? 0;
  if (timedOut * 10 > row.calls) {
    warnings.push(
      `${timedOut} of ${row.calls} ${row.tool} calls ran out of time. Use a lower effort, or raise time.budget_ms if every client you use waits longer.`,
    );
  }
  const unheard = (row.cancelled ?? 0) + (row.abandoned ?? 0);
  if (unheard * 10 > row.calls) {
    warnings.push(
      `${unheard} of ${row.calls} ${row.tool} calls were cancelled or abandoned by the client. If it gives up before the server's time budget runs out, lower time.budget_ms.`,
    );
  }
  if (row.failed * 10 > row.calls) {
    warnings.push(
      `${row.failed} of ${row.calls} ${row.tool} calls produced nothing usable. Check the models with the smoke script.`,
    );
  }
  if (row.tool === "full_review" && row.ruled > 0) {
    const share = row.no_disagreement / row.ruled;
    if (share > thresholds.no_disagreement_share) {
      warnings.push(
        `full_review found no material disagreement in ${percent(share)} of reviews. The second model is adding little. ` +
          "This cannot tell rubber-stamping from real agreement.",
      );
    }
    const picks = row.pick_claude + row.pick_second + row.pick_none;
    const sameSide = picks === 0 ? 0 : Math.max(row.pick_claude, row.pick_second) / picks;
    if (sameSide > thresholds.chairman_same_side_share) {
      const side = row.pick_claude >= row.pick_second ? "the assistant" : "the second model";
      warnings.push(
        `The chairman picked ${side} in ${percent(sameSide)} of reviews. Either one model is much better or the chairman is biased. Try another chairman.`,
      );
    }
  }
  if (row.tool === "challenge" && row.verdicts > 0) {
    const share = row.verdict_agree / row.verdicts;
    if (share > thresholds.challenge_agree_share) {
      warnings.push(`challenge returned "agree" in ${percent(share)} of calls. This may be rubber-stamping.`);
    }
  }
  // The share is of calls whose outcome was recorded. A call with no recorded
  // outcome says nothing either way, so it is not counted as "did not change".
  // Only a call whose result went back can have an outcome.
  const delivered = row.completed ?? row.calls;
  if (row.outcomes === 0 || row.outcomes * 2 < delivered) {
    warnings.push(
      `An outcome was recorded for only ${row.outcomes} of ${delivered} ${row.tool} calls, so there is too little to say whether it changes answers.`,
    );
  } else {
    const changedShare = row.changed / row.outcomes;
    if (changedShare < thresholds.changed_answer_share && row.useful === 0) {
      warnings.push(
        `${row.tool} changed the answer in ${percent(changedShare)} of the calls with a recorded outcome and has no "useful" ratings. It is not earning its cost.`,
      );
    }
  }
  return warnings;
}

function toolStats(row: ToolRow, latencies: readonly number[]): ToolStats {
  return {
    calls: row.calls,
    failed: row.failed ?? 0,
    cost_usd: row.cost_usd ?? 0,
    endings: {
      completed: row.completed ?? row.calls,
      failed: row.errored ?? 0,
      timed_out: row.timed_out ?? 0,
      cancelled: row.cancelled ?? 0,
      abandoned: row.abandoned ?? 0,
      in_progress: row.in_progress ?? 0,
    },
    cost_usd_undelivered: row.cost_undelivered ?? 0,
    latency_ms: latencyOf(latencies),
    outcomes_recorded: row.outcomes,
    answer_changed: row.changed,
    ratings: { useful: row.useful, noise: row.noise },
    ...(row.ruled > 0
      ? {
          rulings: {
            total: row.ruled,
            no_material_disagreement: row.no_disagreement,
            picked_claude: row.pick_claude,
            picked_second: row.pick_second,
            no_clear_difference: row.pick_none,
          },
        }
      : {}),
    ...(row.verdicts > 0 ? { verdicts: { total: row.verdicts, agree: row.verdict_agree } } : {}),
  };
}

export async function computeStats(
  db: D1Database,
  days: number,
  thresholds: Thresholds,
  /** The time budget of a background job, which decides when an unfinished one is read as lost. */
  jobBudgetMs: number = DEFAULT_JOBS.budget_ms,
): Promise<Stats> {
  const since = new Date(Date.now() - days * 24 * 60 * 60 * 1000).toISOString();
  const stale = new Date(Date.now() - ABANDONED_AFTER_MS).toISOString();
  const lostBefore = new Date(Date.now() - jobBudgetMs - JOB_LOST_AFTER_MS).toISOString();
  // Reads that do not depend on each other, so they go out together.
  const [summary, toolLatency, stages, jobs, jobSteps] = await Promise.all([
    db.prepare(QUERY).bind(since, stale, lostBefore).all<ToolRow>(),
    db.prepare(TOOL_LATENCY).bind(since).all<{ name: string; latency_ms: number }>(),
    db.prepare(STAGES).bind(since).all<StageRow>(),
    db.prepare(JOBS).bind(since, lostBefore).first<JobsRow>(),
    db.prepare(JOB_STEPS).bind(since, lostBefore).all<StepRow>(),
  ]);
  const latencies = byName(toolLatency.results);
  const tools: Record<string, ToolStats> = {};
  const warnings: string[] = [];
  const totals = { calls: 0, cost: 0, timed_out: 0, cancelled: 0, abandoned: 0, undelivered: 0 };
  for (const row of summary.results) {
    tools[row.tool] = toolStats(
      row,
      (latencies.get(row.tool) ?? []).map((item) => item.latency_ms),
    );
    warnings.push(...warningsFor(row, thresholds));
    totals.calls += row.calls;
    totals.cost += row.cost_usd ?? 0;
    totals.timed_out += row.timed_out ?? 0;
    totals.cancelled += row.cancelled ?? 0;
    totals.abandoned += row.abandoned ?? 0;
    totals.undelivered += row.cost_undelivered ?? 0;
  }
  const models: Record<string, ModelStats> = {};
  for (const [name, rows] of [...byName(stages.results)].sort(([a], [b]) => a.localeCompare(b))) {
    models[name] = modelStats(rows);
  }
  const background = backgroundStats(jobs, jobSteps.results);
  const lostWarning = lostJobsWarning(background);
  if (lostWarning !== null) {
    warnings.push(lostWarning);
  }
  return {
    days,
    since,
    total_calls: totals.calls,
    total_cost_usd: totals.cost,
    total_timed_out: totals.timed_out,
    total_cancelled: totals.cancelled,
    total_abandoned: totals.abandoned,
    total_cost_usd_undelivered: totals.undelivered,
    tools,
    models,
    background,
    warnings,
    note:
      `Warnings appear once a tool has ${thresholds.min_calls} or more calls in the period. ` +
      "Whether an answer changed is reported by the assistant itself, so treat it as a rough signal. " +
      "Latency covers calls that ended on the server; a timed-out call counts at the time budget. " +
      "An abandoned call that was dropped before it could record its end has no cost in the log, " +
      "though the provider may have charged for it: the provider's own activity page is the full record. " +
      "`background` covers calls made with `background: true`: a lost job is one that stopped before it finished, " +
      "and `steps` says at which step.",
  };
}
