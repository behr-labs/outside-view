// How a failed call is described: to the caller, and in the call log. Both are
// a code and fixed text. Neither carries input text, model output or upstream
// error text.

import { GuardError } from "../guard.ts";
import type { Ending } from "../log.ts";
import { ModelCallError } from "../openrouter/client.ts";
import { ToolInputError } from "./shared.ts";
import { CallStoppedError } from "./stages.ts";

export type JobErrorCode =
  | "background_unavailable"
  | "too_many_jobs"
  | "too_many_calls"
  | "ticket_invalid"
  | "job_not_found"
  | "job_lost"
  | "collect_failed";

const JOB_MESSAGES: Readonly<Record<JobErrorCode, string>> = {
  background_unavailable:
    "This server cannot run a background job right now. Make the call without `background`.",
  too_many_jobs:
    "Too many background jobs are already running for this account. Collect one with get_review, or wait for one to finish.",
  too_many_calls:
    "This account has made as many calls in the last hour as this server allows. Nothing was sent. Wait before making another.",
  ticket_invalid: "That is not a ticket. Pass the `ticket` exactly as the background call returned it.",
  job_not_found:
    "No job is waiting under this ticket for this account. It was never started, its result was already collected, or it has expired. Nothing can be recovered: start the call again.",
  job_lost:
    "The job stopped before it finished and nothing was kept. Start the call again, with a lower `effort` if you set one.",
  collect_failed:
    "The job could not be reached just now. Nothing was changed or lost: call get_review again with the same ticket.",
};

/** A problem with a background job, or a call over its account's limit. The message is fixed text and safe to show to the caller. */
export class JobError extends Error {
  override readonly name = "JobError";
  readonly code: JobErrorCode;
  constructor(code: JobErrorCode) {
    super(JOB_MESSAGES[code]);
    this.code = code;
  }
}

export interface Failure {
  readonly error: string;
  readonly message: string;
}

/** What a caller is told about a failure. An unknown failure says nothing about its cause. */
export function describeFailure(error: unknown): Failure {
  if (error instanceof GuardError || error instanceof ModelCallError || error instanceof JobError) {
    return { error: error.code, message: error.message };
  }
  if (error instanceof ToolInputError) {
    return { error: "invalid_input", message: error.message };
  }
  if (error instanceof CallStoppedError) {
    return { error: "cancelled", message: error.message };
  }
  return { error: "internal_error", message: "The server hit an unexpected problem. Nothing was returned." };
}

/** How a call that threw ended, for the log. A code and an enum, never the error's text. */
export function endingOf(error: unknown): Pick<Ending, "status" | "error"> {
  if (error instanceof CallStoppedError) {
    // The client closed the connection. If it sent a cancel message, the row already says "cancelled" and keeps it.
    return { status: "abandoned", error: null };
  }
  if (error instanceof ModelCallError) {
    return { status: error.code === "timeout" ? "timed_out" : "failed", error: error.code };
  }
  if (error instanceof GuardError || error instanceof JobError) {
    return { status: "failed", error: error.code };
  }
  return { status: "failed", error: error instanceof ToolInputError ? "invalid_input" : "internal_error" };
}
