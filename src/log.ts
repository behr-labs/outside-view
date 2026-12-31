// The call log: one row of metadata per tool call, in D1. The row is written
// when the call starts and updated when it ends, so a call that never ends
// (the client gave up and the request was dropped) still leaves a trace. Each
// model call a tool call made gets a row of its own in `call_stages`.
//
// Security invariant: no request or response body is ever stored. A row is
// built here from a fixed list of metadata fields. `CallRow` has no field
// that could hold content, and the writer accepts nothing but a `CallRow`.

import { type ChairmanResult, CLAUDE_SOURCE } from "./tools/chairman.ts";
import type { ChallengeResult } from "./tools/challenge.ts";
import type { FullReviewResult } from "./tools/full-review.ts";
import type { IndependentViewResult, PanelResult } from "./tools/independent-view.ts";
import type { StageRecord } from "./tools/stages.ts";

export type ChairmanPick = "claude" | "second" | "no_clear_difference";
export type Rating = "useful" | "noise";
/**
 * Why a call produced nothing usable, if it did not. "empty_answer": the
 * second model's reply held no answer. "parse_failed": a reply did not fit
 * the shape. "chairman_failed": the chairman's call failed, or its ruling was
 * unusable, after the second model had answered.
 */
export type Failure = "empty_answer" | "parse_failed" | "chairman_failed";

/** Exactly the columns of the `calls` table that a tool call fills in. */
export interface CallRow {
  readonly call_id: string;
  readonly timestamp: string;
  readonly tool: "independent_view" | "challenge" | "chairman" | "full_review";
  readonly second_model: string | null;
  readonly chairman_model: string | null;
  readonly lens: string | null;
  readonly effort: string | null;
  readonly prompt_version: string;
  readonly author: "claude" | "user" | null;
  readonly challenge_verdict: "agree" | "partly_disagree" | "disagree" | null;
  readonly n_disagreements: number | null;
  readonly n_fact_disagreements: number | null;
  readonly chairman_pick: ChairmanPick | null;
  readonly cost_usd: number | null;
  readonly latency_ms: number;
  readonly failure: Failure | null;
  /** Model calls made, retries included. */
  readonly attempts: number | null;
  /** Sources a web search returned. Null when the call did not search. */
  readonly web_sources: number | null;
  /** Findings and claims that named a source the search did not return. Null when the call did not search. */
  readonly web_unmatched: number | null;
}

const EMPTY = {
  second_model: null,
  chairman_model: null,
  lens: null,
  effort: null,
  author: null,
  challenge_verdict: null,
  n_disagreements: null,
  n_fact_disagreements: null,
  chairman_pick: null,
  web_sources: null,
  web_unmatched: null,
} as const;

/** The web search counts of a result. Numbers only. */
function webCounts(result: IndependentViewResult): Pick<CallRow, "web_sources" | "web_unmatched"> {
  return result.web === undefined
    ? { web_sources: null, web_unmatched: null }
    : { web_sources: result.web.sources.length, web_unmatched: result.web.unmatched_citations };
}

/** The failure of one model call, read from its flags. */
function failureOf(result: {
  readonly parse_failed: boolean;
  readonly empty_answer: boolean;
}): Failure | null {
  if (result.empty_answer) {
    return "empty_answer";
  }
  return result.parse_failed ? "parse_failed" : null;
}

function now(): string {
  return new Date().toISOString();
}

/** Counts and the pick from a chairman's ruling. Numbers and an enum only. */
function ruling(
  result: ChairmanResult,
): Pick<CallRow, "n_disagreements" | "n_fact_disagreements" | "chairman_pick"> {
  const disagreements = result.response?.disagreements;
  const source = result.more_reliable_source;
  const isClaude = (name: string) => name.toLowerCase() === CLAUDE_SOURCE;
  // "claude" against "second" only means something when exactly one of the
  // two answers is the assistant's. Otherwise the pick is left empty.
  const oneIsClaude = Object.values(result.mapping).filter(isClaude).length === 1;
  let pick: ChairmanPick | null = null;
  if (source === "no_clear_difference") {
    pick = source;
  } else if (source !== null && oneIsClaude) {
    pick = isClaude(source) ? "claude" : "second";
  }
  return {
    n_disagreements: disagreements?.length ?? null,
    n_fact_disagreements: disagreements?.filter((item) => item.type === "fact").length ?? null,
    chairman_pick: pick,
  };
}

export function rowForIndependentView(result: IndependentViewResult): CallRow {
  return {
    ...EMPTY,
    call_id: result.call_id,
    timestamp: now(),
    tool: "independent_view",
    ...webCounts(result),
    second_model: result.model,
    lens: result.lens,
    effort: result.effort,
    prompt_version: result.prompt_version,
    cost_usd: result.usage.cost_usd,
    latency_ms: result.latency_ms,
    failure: failureOf(result),
    attempts: result.attempts,
  };
}

/** A panel is one call. Its models are in the stage rows, so no single one is named here. */
export function rowForPanel(result: PanelResult): CallRow {
  const views = result.panel.flatMap((seat) => (seat.view === null ? [] : [seat.view]));
  // Every seat answered from the same search, so its sources are counted once.
  const searched = views.find((view) => view.web !== undefined);
  return {
    ...EMPTY,
    ...(searched === undefined
      ? {}
      : {
          web_sources: searched.web?.sources.length ?? null,
          web_unmatched: views.reduce((sum, view) => sum + (view.web?.unmatched_citations ?? 0), 0),
        }),
    call_id: result.call_id,
    timestamp: now(),
    tool: "independent_view",
    lens: result.lens,
    effort: result.effort,
    prompt_version: result.prompt_version,
    cost_usd: result.total_cost_usd,
    latency_ms: result.total_latency_ms,
    // The panel produced nothing usable only if no seat did.
    failure: views.some((view) => failureOf(view) === null) ? null : "empty_answer",
    attempts: views.reduce((sum, view) => sum + view.attempts, 0),
  };
}

export function rowForChallenge(result: ChallengeResult): CallRow {
  return {
    ...EMPTY,
    call_id: result.call_id,
    timestamp: now(),
    tool: "challenge",
    second_model: result.model,
    lens: result.lens,
    effort: result.effort,
    prompt_version: result.prompt_version,
    author: result.author,
    challenge_verdict: result.response?.verdict ?? null,
    cost_usd: result.usage.cost_usd,
    latency_ms: result.latency_ms,
    failure: failureOf(result),
    attempts: result.attempts,
  };
}

export function rowForChairman(result: ChairmanResult): CallRow {
  return {
    ...EMPTY,
    ...ruling(result),
    call_id: result.call_id,
    timestamp: now(),
    tool: "chairman",
    chairman_model: result.model,
    effort: result.effort,
    prompt_version: result.prompt_version,
    cost_usd: result.usage.cost_usd,
    latency_ms: result.latency_ms,
    failure: failureOf(result),
    attempts: result.attempts,
  };
}

export function rowForFullReview(result: FullReviewResult): CallRow {
  const { chairman, second_opinion: second } = result;
  let failure: Failure | null;
  if (result.degraded_reason === "chairman_failed") {
    failure = "chairman_failed";
  } else {
    failure = failureOf(second) ?? (chairman === null ? null : failureOf(chairman));
  }
  return {
    ...EMPTY,
    ...(chairman === null ? {} : ruling(chairman)),
    call_id: result.call_id,
    timestamp: now(),
    tool: "full_review",
    ...webCounts(second),
    second_model: second.model,
    chairman_model: chairman?.model ?? null,
    lens: second.lens,
    effort: second.effort,
    prompt_version: second.prompt_version,
    cost_usd: result.total_cost_usd,
    latency_ms: result.total_latency_ms,
    failure,
    attempts: second.attempts + (chairman?.attempts ?? 0),
  };
}

/**
 * How a call ended.
 * - "started": not ended yet, as far as the log knows.
 * - "completed": a result went back, usable or not (`failure` and `degraded` say which).
 * - "failed": it ended with an error other than running out of time.
 * - "timed_out": the server's own deadline cut it short.
 * - "cancelled": the client sent a cancel message for it.
 * - "abandoned": the client closed the connection before the result was ready.
 *   A row left at "started" long after its budget ran out is read as abandoned
 *   too: the request was dropped before it could write its ending.
 */
export type CallStatus = "started" | "completed" | "failed" | "timed_out" | "cancelled" | "abandoned";

/** What is known when a call starts. */
export interface StartRow {
  readonly call_id: string;
  readonly tool: CallRow["tool"];
  /** The models the call means to use. The final row says which were used. */
  readonly second_model: string | null;
  readonly chairman_model: string | null;
  readonly lens: string | null;
  readonly effort: string | null;
  readonly prompt_version: string;
  readonly budget_ms: number;
  readonly request_key: string | null;
  /** True for a call that runs as a background job. */
  readonly background?: boolean;
  /** A hash of who made the call. See `ownerKey` in src/jobs/log.ts. */
  readonly owner_key?: string;
}

/** What one account may do. Applied only to a row that has an `owner_key`. */
export interface StartLimits {
  /** Calls in the last hour, direct and background together. */
  readonly per_hour: number;
  /** Background jobs at a time. A row older than `since` that never ended is not counted as running. */
  readonly running?: { readonly max: number; readonly since: Date };
}

/**
 * What came of logging the start of a call. "too_many_calls" and
 * "too_many_jobs": the account is at a limit, no row was written and the call
 * must not be made. "not_logged": the log could not be written.
 */
export type Started = "logged" | "too_many_calls" | "too_many_jobs" | "not_logged";

/** How a call ended, with the metadata row of its result when it had one. */
export interface Ending {
  readonly status: Exclude<CallStatus, "started">;
  /** The code of the error that ended it. Letters and underscores only. */
  readonly error: string | null;
  readonly degraded: "second_opinion_empty" | "chairman_failed" | "chairman_deferred" | null;
  readonly row: CallRow | null;
  readonly latency_ms: number;
  readonly stages: readonly StageRecord[];
}

/**
 * A key that a cancel message can be matched on: a hash of who is calling and
 * the request's own ID. The ID is chosen by the client, so it is never stored
 * as it came. Null when either part is missing.
 */
export async function requestKey(principal: string | undefined, requestId: unknown): Promise<string | null> {
  if (principal === undefined || (typeof requestId !== "string" && typeof requestId !== "number")) {
    return null;
  }
  const bytes = new TextEncoder().encode(`${principal}\n${typeof requestId}\n${requestId}`);
  const digest = new Uint8Array(await crypto.subtle.digest("SHA-256", bytes));
  return Array.from(digest.slice(0, 16), (byte) => byte.toString(16).padStart(2, "0")).join("");
}

const HOUR_MS = 3_600_000;
const RECENT = "(SELECT COUNT(*) FROM calls WHERE owner_key = ?12 AND timestamp >= ?13)";
const RUNNING =
  "(SELECT COUNT(*) FROM calls WHERE owner_key = ?12 AND status = 'started' AND background = 1 AND timestamp >= ?15)";

/**
 * Writes the row for a call that is starting, if its account is under its
 * limits. The counting and the writing are one statement, so calls that arrive
 * together are counted one after the other.
 */
export async function startCall(
  db: D1Database | undefined,
  row: StartRow,
  limits?: StartLimits,
): Promise<Started> {
  if (db === undefined) {
    return "not_logged";
  }
  const values = [
    row.call_id,
    now(),
    row.tool,
    row.second_model,
    row.chairman_model,
    row.lens,
    row.effort,
    row.prompt_version,
    row.budget_ms,
    row.request_key,
    row.background === true ? 1 : null,
    row.owner_key ?? null,
  ];
  const conditions: string[] = [];
  if (limits !== undefined && row.owner_key !== undefined) {
    conditions.push(`${RECENT} < ?14`);
    values.push(new Date(Date.now() - HOUR_MS).toISOString(), limits.per_hour);
    if (limits.running !== undefined) {
      conditions.push(`${RUNNING} < ?16`);
      values.push(limits.running.since.toISOString(), limits.running.max);
    }
  }
  try {
    const written = await db
      .prepare(
        `INSERT INTO calls (call_id, timestamp, tool, second_model, chairman_model, lens, effort_level, prompt_version,
           status, budget_ms, request_key, background, owner_key)
         SELECT ?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8, 'started', ?9, ?10, ?11, ?12
         ${conditions.length === 0 ? "" : `WHERE ${conditions.join(" AND ")}`}
         RETURNING call_id`,
      )
      .bind(...values)
      .first();
    if (written !== null) {
      return "logged";
    }
    // Which limit it was. The hourly one is named when it applies: waiting for a job would not help.
    const hour = await db
      .prepare("SELECT COUNT(*) AS calls FROM calls WHERE owner_key = ?1 AND timestamp >= ?2")
      .bind(row.owner_key ?? null, new Date(Date.now() - HOUR_MS).toISOString())
      .first<{ calls: number }>();
    return limits?.running === undefined || (hour?.calls ?? 0) >= limits.per_hour
      ? "too_many_calls"
      : "too_many_jobs";
  } catch {
    return "not_logged";
  }
}

/** Most calls whose rows one tidy-up deletes, so that it stays a small write. */
const TIDY_CALLS = 200;

/**
 * Deletes the rows of calls older than `keepDays`, oldest first and a few at a
 * time. Run after each call, so the log needs no timer of its own. A failure
 * is left for the next run.
 */
export async function tidyLog(db: D1Database | undefined, keepDays: number): Promise<void> {
  if (db === undefined) {
    return;
  }
  const before = new Date(Date.now() - keepDays * 24 * HOUR_MS).toISOString();
  const old = "SELECT call_id FROM calls WHERE timestamp < ?1 ORDER BY timestamp, call_id LIMIT ?2";
  try {
    if ((await db.prepare(old).bind(before, 1).first()) === null) {
      return;
    }
    // One transaction, and `calls` last: the other two find their rows through it.
    await db.batch(
      ["call_stages", "job_steps", "calls"].map((table) =>
        db.prepare(`DELETE FROM ${table} WHERE call_id IN (${old})`).bind(before, TIDY_CALLS),
      ),
    );
  } catch {
    // Nothing is lost: the rows are still there for the next run.
  }
}

/**
 * Writes how a call ended, with one row per stage. A call that a cancel
 * message has already marked stays "cancelled"; what it cost is still
 * recorded. Returns false if nothing could be written.
 */
export async function finishCall(
  db: D1Database | undefined,
  callId: string,
  ending: Ending,
): Promise<boolean> {
  if (db === undefined) {
    return false;
  }
  const { row, stages } = ending;
  const stageCost = stages.every((stage) => stage.cost_usd === null)
    ? null
    : stages.reduce((sum, stage) => sum + (stage.cost_usd ?? 0), 0);
  try {
    const update = db
      .prepare(
        `UPDATE calls SET
           status = CASE WHEN status = 'cancelled' THEN status ELSE ?2 END,
           error = ?3, degraded = ?4, finished_at = ?5, latency_ms = ?6, cost_usd = ?7, attempts = ?8,
           second_model = COALESCE(?9, second_model), chairman_model = COALESCE(?10, chairman_model),
           lens = COALESCE(?11, lens), effort_level = COALESCE(?12, effort_level),
           author = ?13, challenge_verdict = ?14, n_disagreements = ?15, n_fact_disagreements = ?16,
           chairman_pick = ?17, failure = ?18, web_sources = ?19, web_unmatched = ?20
         WHERE call_id = ?1`,
      )
      .bind(
        callId,
        ending.status,
        ending.error,
        ending.degraded,
        now(),
        ending.latency_ms,
        // What the stages cost is known even when the call as a whole has no result.
        row?.cost_usd ?? stageCost,
        row?.attempts ?? stages.reduce((sum, stage) => sum + (stage.attempts ?? 0), 0),
        row?.second_model ?? null,
        row?.chairman_model ?? null,
        row?.lens ?? null,
        row?.effort ?? null,
        row?.author ?? null,
        row?.challenge_verdict ?? null,
        row?.n_disagreements ?? null,
        row?.n_fact_disagreements ?? null,
        row?.chairman_pick ?? null,
        row?.failure ?? null,
        row?.web_sources ?? null,
        row?.web_unmatched ?? null,
      );
    const inserts = stages.map((stage, index) =>
      db
        .prepare(
          `INSERT OR REPLACE INTO call_stages (call_id, seq, stage, model, model_served, provider_served, status,
             error, started_ms, latency_ms, attempts, prompt_tokens, completion_tokens, reasoning_tokens, cost_usd)
           VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8, ?9, ?10, ?11, ?12, ?13, ?14, ?15)`,
        )
        .bind(
          callId,
          index,
          stage.stage,
          stage.model,
          stage.model_served,
          stage.provider_served,
          stage.status,
          stage.error,
          stage.started_ms,
          stage.latency_ms,
          stage.attempts,
          stage.prompt_tokens,
          stage.completion_tokens,
          stage.reasoning_tokens,
          stage.cost_usd,
        ),
    );
    const [updated] = await db.batch([update, ...inserts]);
    return (updated?.meta.changes ?? 0) > 0;
  } catch {
    return false;
  }
}

/** How long after it started a call can still be cancelled by a message. Longer than any budget. */
const CANCEL_WINDOW_MS = 10 * 60 * 1000;

/**
 * Marks a running call as cancelled by its request key. Returns false when no
 * running call has that key. The call itself may be running in another
 * request, which reads this mark before it starts a further stage.
 */
export async function cancelCall(db: D1Database | undefined, key: string | null): Promise<boolean> {
  if (db === undefined || key === null) {
    return false;
  }
  try {
    const result = await db
      .prepare(
        "UPDATE calls SET status = 'cancelled', finished_at = ?2 WHERE request_key = ?1 AND status = 'started' AND timestamp >= ?3",
      )
      .bind(key, now(), new Date(Date.now() - CANCEL_WINDOW_MS).toISOString())
      .run();
    return (result.meta.changes ?? 0) > 0;
  } catch {
    return false;
  }
}

/** True when a cancel message has marked the call. False when that cannot be read. */
export async function isCancelled(db: D1Database | undefined, callId: string): Promise<boolean> {
  if (db === undefined) {
    return false;
  }
  try {
    const row = await db
      .prepare("SELECT status FROM calls WHERE call_id = ?1")
      .bind(callId)
      .first<{ status: string | null }>();
    return row?.status === "cancelled";
  } catch {
    return false;
  }
}

/**
 * Writes one finished row in a single step, for callers that have no start to
 * record. Returns false if it could not be written; a logging failure
 * never fails the tool call, and nothing about it is written anywhere else.
 */
export async function writeCall(db: D1Database | undefined, row: CallRow): Promise<boolean> {
  if (db === undefined) {
    return false;
  }
  try {
    await db
      .prepare(
        `INSERT INTO calls (call_id, timestamp, tool, second_model, chairman_model, lens, effort_level, prompt_version,
           author, challenge_verdict, n_disagreements, n_fact_disagreements, chairman_pick, cost_usd, latency_ms,
           failure, attempts, web_sources, web_unmatched)
         VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8, ?9, ?10, ?11, ?12, ?13, ?14, ?15, ?16, ?17, ?18, ?19)`,
      )
      .bind(
        row.call_id,
        row.timestamp,
        row.tool,
        row.second_model,
        row.chairman_model,
        row.lens,
        row.effort,
        row.prompt_version,
        row.author,
        row.challenge_verdict,
        row.n_disagreements,
        row.n_fact_disagreements,
        row.chairman_pick,
        row.cost_usd,
        row.latency_ms,
        row.failure,
        row.attempts,
        row.web_sources,
        row.web_unmatched,
      )
      .run();
    return true;
  } catch {
    return false;
  }
}

/** Records what happened after a review. Returns false if there is no such call. */
export async function recordOutcome(
  db: D1Database,
  callId: string,
  changedAnswer: boolean,
  rating: Rating | undefined,
): Promise<boolean> {
  const statement =
    rating === undefined
      ? db
          .prepare("UPDATE calls SET changed_answer = ?2 WHERE call_id = ?1")
          .bind(callId, changedAnswer ? 1 : 0)
      : db
          .prepare("UPDATE calls SET changed_answer = ?2, rating = ?3 WHERE call_id = ?1")
          .bind(callId, changedAnswer ? 1 : 0, rating);
  const result = await statement.run();
  return (result.meta.changes ?? 0) > 0;
}
