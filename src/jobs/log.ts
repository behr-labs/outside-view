// The log of a background job, in D1, beside the call log.
//
// A job's call has a row in `calls` like any other. Each step of the job also
// gets a row in `job_steps`, written when the step starts and updated when it
// ends. The point is to make a job that the platform stopped visible: the
// platform gives no signal when it stops one (for example for using too much
// CPU time), and a Worker cannot read its own CPU time. What is left is a
// step that started and never ended. Such a row is marked `lost` when the job
// is found dead, and `stats` counts them.
//
// What stopping looks like, measured on the free plan in December 2026 with
// a throwaway Worker: the documented 10 ms of CPU time per run is enforced
// loosely. An alarm that used about a quarter of a second finished; one that
// used a second or more was stopped and run again by the platform with its
// memory gone, and requests that used about 50 ms were refused now and then.
// A job uses a few milliseconds, so the limit is not expected to bite, and
// these rows are how it would show if it did.
//
// Security invariant: these rows hold IDs, enums, times and numbers. No
// function here accepts a field that could hold a question or an answer.
// A logging failure never fails the job, and nothing about it is written
// anywhere else.

import type { StageName, StageStatus } from "../tools/stages.ts";

export type JobStep = "accept" | StageName | "seal" | "collect" | "expire";
export type StepStatus = StageStatus | "lost";

function now(): string {
  return new Date().toISOString();
}

/**
 * A stable key for who started a job, so that their running jobs can be
 * counted. A plain hash of the caller's address: a pseudonym, not a secret. Someone
 * who can read the log and try addresses can tell which jobs one account
 * started. The log holds no content for that to lead to.
 */
export async function ownerKey(principal: string): Promise<string> {
  const bytes = new TextEncoder().encode(`owner\n${principal}`);
  const digest = new Uint8Array(await crypto.subtle.digest("SHA-256", bytes));
  return Array.from(digest.slice(0, 16), (byte) => byte.toString(16).padStart(2, "0")).join("");
}

/**
 * How many jobs this caller has running: started since `since` and not yet
 * ended. Null when that cannot be read, which the caller treats as "too many".
 */
export async function countRunningJobs(db: D1Database, owner: string, since: Date): Promise<number | null> {
  try {
    const row = await db
      .prepare(
        "SELECT COUNT(*) AS running FROM calls WHERE owner_key = ?1 AND status = 'started' AND background = 1 AND timestamp >= ?2",
      )
      .bind(owner, since.toISOString())
      .first<{ running: number }>();
    return row?.running ?? null;
  } catch {
    return null;
  }
}

/** Records that a step has started. Returns its number, for `stepEnded`, or null if it could not be written. */
export async function stepStarted(
  db: D1Database | undefined,
  callId: string,
  step: JobStep,
): Promise<number | null> {
  return writeStep(db, callId, step, "started", null, null);
}

/** Records how a started step ended. */
export async function stepEnded(
  db: D1Database | undefined,
  callId: string,
  seq: number | null,
  status: StepStatus,
  error: string | null,
  wallMs: number,
): Promise<void> {
  if (db === undefined || seq === null) {
    return;
  }
  try {
    await db
      .prepare("UPDATE job_steps SET status = ?3, error = ?4, wall_ms = ?5 WHERE call_id = ?1 AND seq = ?2")
      .bind(callId, seq, status, error, Math.round(wallMs))
      .run();
  } catch {
    // Not logged, and not an error for the job.
  }
}

/** Records a step that has already ended, in one write. */
export async function stepDone(
  db: D1Database | undefined,
  callId: string,
  step: JobStep,
  status: StepStatus,
  error: string | null,
  wallMs: number,
): Promise<void> {
  await writeStep(db, callId, step, status, error, Math.round(wallMs));
}

async function writeStep(
  db: D1Database | undefined,
  callId: string,
  step: JobStep,
  status: StepStatus | "started",
  error: string | null,
  wallMs: number | null,
): Promise<number | null> {
  if (db === undefined) {
    return null;
  }
  try {
    // The number is taken in the same statement, so two steps that start
    // together (the seats of a panel) cannot take the same one.
    const row = await db
      .prepare(
        `INSERT INTO job_steps (call_id, seq, step, status, error, started_at, wall_ms)
         SELECT ?1, COALESCE(MAX(seq) + 1, 0), ?2, ?3, ?4, ?5, ?6 FROM job_steps WHERE call_id = ?1
         RETURNING seq`,
      )
      .bind(callId, step, status, error, now(), wallMs)
      .first<{ seq: number }>();
    return row?.seq ?? null;
  } catch {
    return null;
  }
}

/**
 * Records that a job's object could not be reached to collect its result.
 * The ticket could not be checked when this is written, so the account is:
 * the row is added only to a background job that `owner` started.
 */
export async function collectFailed(
  db: D1Database | undefined,
  callId: string,
  owner: string,
): Promise<void> {
  if (db === undefined) {
    return;
  }
  try {
    await db
      .prepare(
        `INSERT INTO job_steps (call_id, seq, step, status, error, started_at, wall_ms)
         SELECT ?1, COALESCE((SELECT MAX(seq) + 1 FROM job_steps WHERE call_id = ?1), 0), 'collect', 'failed', 'collect_failed', ?3, NULL
         WHERE EXISTS (SELECT 1 FROM calls WHERE call_id = ?1 AND owner_key = ?2 AND background = 1)`,
      )
      .bind(callId, owner, now())
      .run();
  } catch {
    // Not logged, and not an error for the caller.
  }
}

/** Records that the result was handed to its caller. */
export async function markCollected(db: D1Database | undefined, callId: string): Promise<void> {
  if (db === undefined) {
    return;
  }
  try {
    await db
      .prepare("UPDATE calls SET collected_at = ?2 WHERE call_id = ?1 AND collected_at IS NULL")
      .bind(callId, now())
      .run();
  } catch {
    // Not logged, and not an error for the job.
  }
}

/**
 * Records that a result expired without being collected: it was paid for and
 * delivered to nobody, which the call log calls "abandoned".
 */
export async function markUncollected(db: D1Database | undefined, callId: string): Promise<void> {
  if (db === undefined) {
    return;
  }
  try {
    await db
      .prepare(
        "UPDATE calls SET status = 'abandoned' WHERE call_id = ?1 AND collected_at IS NULL AND background = 1 AND status <> 'started'",
      )
      .bind(callId)
      .run();
  } catch {
    // Not logged, and not an error for the job.
  }
}

/**
 * Records that a job was found dead: its memory was gone before it finished.
 * Every step still at "started" is marked "lost", and the call is ended as
 * failed with the code `job_lost`. A call that already has an ending keeps it.
 */
export async function markLost(db: D1Database | undefined, callId: string): Promise<void> {
  if (db === undefined) {
    return;
  }
  try {
    await db.batch([
      db
        .prepare("UPDATE job_steps SET status = 'lost' WHERE call_id = ?1 AND status = 'started'")
        .bind(callId),
      db
        .prepare(
          "UPDATE calls SET status = 'failed', error = 'job_lost', finished_at = ?2 WHERE call_id = ?1 AND status = 'started'",
        )
        .bind(callId, now()),
    ]);
  } catch {
    // Not logged, and not an error for the job.
  }
}
