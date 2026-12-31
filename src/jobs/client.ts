// The Worker's side of a background job: starting one and collecting its
// result. The job itself is in job.ts.
//
// Starting a job does everything that can refuse the call before a ticket is
// handed out: the caller's recent calls and running jobs are counted, and the tool's own
// checks (the input cap, the confidentiality tripwire, the model allowlist,
// vendor independence) are run once here with the network closed. A call
// that would be refused is refused at once, not minutes later.

import { PROMPT_VERSION } from "../config/prompts.ts";
import { finishCall, startCall, tidyLog } from "../log.ts";
import { JOB_LOST_AFTER_MS } from "../stats.ts";
import { endingOf, JobError } from "../tools/failure.ts";
import type { NamedTool } from "../tools/registry.ts";
import type { ToolContext } from "../tools/shared.ts";
import { newTracker } from "../tools/stages.ts";
import type { JobPayload } from "./job.ts";
import { collectFailed, ownerKey } from "./log.ts";
import { encodeTicket, newKey, parseTicket } from "./seal.ts";

export interface StartedJob {
  readonly status: "started";
  readonly call_id: string;
  readonly tool: string;
  /** Collects the result. It holds the only key to it, so it is a secret of this conversation. */
  readonly ticket: string;
  /** The longest the job runs, in seconds. */
  readonly budget_s: number;
  readonly next_step: string;
}

/** Raised when the tool's own checks refuse a call before its job starts. Carries the call's ID for the caller. */
export class RefusedBeforeStart extends Error {
  override readonly name = "RefusedBeforeStart";
  readonly callId: string;
  constructor(cause: unknown, callId: string) {
    super("The call was refused before its job started.", { cause });
    this.callId = callId;
  }
}

/**
 * Makes a call to a job's object, and makes it once more if it throws. A call
 * to a Durable Object can fail for a moment without the job being at fault
 * (the object was reset, or a deploy replaced its code), so `call` asks for a
 * new stub each time. Only for a call that is safe to repeat: `start` answers
 * a repeat of the start it already accepted with the same yes, `collect`
 * changes nothing, and `release` does nothing the second time.
 */
async function twice<T>(call: () => Promise<T>): Promise<T> {
  try {
    return await call();
  } catch {
    return await call();
  }
}

/**
 * Runs the tool with the network closed. Everything a tool checks, it checks
 * before its first model call, so reaching the network means the checks passed.
 */
async function refusal(tool: NamedTool, parsed: unknown, context: ToolContext): Promise<unknown> {
  let reached = false;
  const closed = (() => {
    reached = true;
    return Promise.reject(new Error("closed"));
  }) as typeof fetch;
  try {
    const { config, apiKey } = context;
    await tool.run(parsed, { config, apiKey, fetch: closed }, newTracker(1000));
  } catch (error) {
    return reached ? undefined : error;
  }
  return undefined;
}

/** Starts a job for a call whose input the MCP layer has already checked against the tool's schema. */
export async function startJob(context: ToolContext, tool: NamedTool, input: unknown): Promise<StartedJob> {
  const { config, db, jobs, principal } = context;
  // A job needs somewhere to run, the log to count jobs in, and an account to bind the result to.
  if (jobs === undefined || db === undefined || principal === undefined) {
    throw new JobError("background_unavailable");
  }
  const budget = config.jobs.budget_ms;
  const owner = await ownerKey(principal);
  const parsed = tool.parse(input);
  const callId = crypto.randomUUID();
  const began = Date.now();
  const logged = await startCall(
    db,
    {
      ...tool.plan(parsed, config),
      call_id: callId,
      prompt_version: PROMPT_VERSION,
      budget_ms: budget,
      request_key: null,
      background: true,
      owner_key: owner,
    },
    {
      per_hour: config.caps.max_calls_per_hour,
      running: { max: config.jobs.max_running, since: new Date(began - budget - JOB_LOST_AFTER_MS) },
    },
  );
  // Without its row a job could not be counted, so it is not started.
  if (logged !== "logged") {
    throw new JobError(logged === "not_logged" ? "background_unavailable" : logged);
  }
  context.waitUntil?.(tidyLog(db, config.log.keep_days));
  const fail = async (error: unknown): Promise<void> => {
    await finishCall(db, callId, {
      ...endingOf(error),
      degraded: null,
      row: null,
      latency_ms: Date.now() - began,
      stages: [],
    });
  };

  const refused = await refusal(tool, parsed, context);
  if (refused !== undefined) {
    await fail(refused);
    throw new RefusedBeforeStart(refused, callId);
  }

  const key = newKey();
  let accepted = false;
  try {
    accepted = await twice(
      async () =>
        await jobs
          .get(jobs.idFromName(callId))
          .start({ callId, principal, key, tool: tool.name, input, config }),
    );
  } catch {
    // Reported below as a code. The error's text is not looked at.
  }
  if (!accepted) {
    const error = new JobError("background_unavailable");
    await fail(error);
    throw error;
  }
  return {
    status: "started",
    call_id: callId,
    tool: tool.name,
    ticket: encodeTicket({ callId, key }),
    budget_s: Math.round(budget / 1000),
    next_step:
      "The call is running in the background. Call get_review with this `ticket` to collect the result; it waits for " +
      "the job and says so if it is still running, in which case call it again. The result is kept for a few minutes " +
      "after the job ends, and is erased a minute after it is collected.",
  };
}

export type Collected =
  | {
      readonly status: "running";
      readonly call_id: string;
      readonly elapsed_s: number;
      readonly steps_done: readonly string[];
      readonly next_step: string;
    }
  | { readonly status: "done"; readonly call_id: string; readonly payload: JobPayload };

/**
 * Collects a job's result by its ticket. `delivered` is asked once the result
 * is in hand: when it says the caller is still there, the stored result is
 * marked as handed over and erased a minute later; when the caller has gone,
 * it is left for the expiry to erase, so a caller that comes back within that
 * time still gets it.
 *
 * If the job's object cannot be reached, even at the second try, the caller
 * is told `collect_failed`: nothing was changed, and the same ticket can be
 * presented again. A result in hand is returned even if marking it as handed
 * over fails: it is then erased by its expiry and not a minute from now.
 */
export async function collectJob(
  context: ToolContext,
  ticketText: string,
  waitMs: number,
  delivered: () => boolean,
): Promise<Collected> {
  const { jobs, principal } = context;
  if (jobs === undefined || principal === undefined) {
    throw new JobError("background_unavailable");
  }
  const ticket = parseTicket(ticketText);
  if (ticket === null) {
    throw new JobError("ticket_invalid");
  }
  const stub = () => jobs.get(jobs.idFromName(ticket.callId));
  const request = { principal, key: ticket.key };
  const began = Date.now();
  // A second try waits only for what is left of the time this call was given.
  const ask = async () =>
    await stub().collect({ ...request, waitMs: Math.max(0, waitMs - (Date.now() - began)) });
  let reply: Awaited<ReturnType<typeof ask>>;
  try {
    reply = await twice(ask);
  } catch {
    // The ticket could not be checked, so the row is written only for a job this account started.
    await collectFailed(context.db, ticket.callId, await ownerKey(principal));
    throw new JobError("collect_failed");
  }
  switch (reply.status) {
    case "not_found":
      throw new JobError("job_not_found");
    case "lost":
      throw new JobError("job_lost");
    case "running":
      return {
        status: "running",
        call_id: ticket.callId,
        elapsed_s: Math.round(reply.elapsed_ms / 1000),
        steps_done: reply.steps_done,
        next_step: "The job is still running. Call get_review again with the same ticket.",
      };
    case "done": {
      const payload = JSON.parse(reply.payload) as JobPayload;
      if (delivered()) {
        try {
          await twice(async () => await stub().release(request));
        } catch {
          // The result is in hand and is returned. Its expiry erases what is stored.
        }
      }
      return { status: "done", call_id: ticket.callId, payload };
    }
  }
}
