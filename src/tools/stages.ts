// Stages: the model calls one tool call is made of, and the time they share.
//
// A tool call gets one tracker. It holds the deadline every stage works to and
// a record of each stage: which model and provider served it, how long it
// took, what it used and cost. The call log is written from these records.
//
// What can run at the same time, and what cannot:
// - Stages that do not read each other's output run concurrently
//   (`runTogether`). Today that is the seats of a panel: several models
//   answering the same question cold.
// - The chairman compares answers, so it cannot start before every answer it
//   compares is in. In full_review it always runs after the second model.
// - The two output modes of one model call are tried one after the other: the
//   second is a retry, made only when the first reply was unusable.
//
// Security invariant: a stage record holds identifiers, enums and numbers. It
// has no field that could hold a question or an answer.

import { ModelCallError, type ModelCallErrorCode, type ModelCallResult } from "../openrouter/client.ts";

export type StageName = "second" | "chairman";
export type StageStatus = "completed" | "failed" | "timed_out";

export interface StageRecord {
  readonly stage: StageName;
  /** The model asked for. */
  readonly model: string;
  readonly model_served: string | null;
  readonly provider_served: string | null;
  readonly status: StageStatus;
  readonly error: ModelCallErrorCode | null;
  /** Milliseconds from the start of the tool call to the start of this stage. */
  readonly started_ms: number;
  readonly latency_ms: number;
  /** Model calls made, retries included. Null when the stage failed before one was counted. */
  readonly attempts: number | null;
  readonly prompt_tokens: number | null;
  readonly completion_tokens: number | null;
  readonly reasoning_tokens: number | null;
  readonly cost_usd: number | null;
}

export interface CallTracker {
  readonly callId: string;
  readonly startedAt: number;
  /** Epoch milliseconds by which every stage must be done. */
  readonly deadlineAt: number;
  /** One record per stage, in the order the stages ended. */
  readonly stages: StageRecord[];
  /**
   * True once the client has cancelled the call or gone away. A stage already
   * running is left to finish, because the provider bills it either way and
   * only its reply says what it cost; no further stage is started.
   */
  readonly stopped: () => boolean | Promise<boolean>;
  /**
   * Told as each stage starts and ends, for a caller that records progress
   * while the call runs: a background job. It is given names, an enum and a
   * duration, never content. It must not throw.
   */
  readonly onStage?: (event: StageEvent) => void;
}

/** A stage starting or ending. `id` pairs the two events of one stage. */
export type StageEvent =
  | { readonly phase: "started"; readonly id: number; readonly stage: StageName }
  | {
      readonly phase: "ended";
      readonly id: number;
      readonly stage: StageName;
      readonly status: StageStatus;
      /** The code of the error that ended it. Never its text. */
      readonly error: string | null;
      readonly wall_ms: number;
    };

/** The call was cancelled, or the client went away, before its next stage. */
export class CallStoppedError extends Error {
  override readonly name = "CallStoppedError";
  constructor() {
    super("The call was cancelled before it finished.");
  }
}

export function newTracker(
  budgetMs: number,
  init: Partial<Pick<CallTracker, "callId" | "stopped" | "onStage">> = {},
): CallTracker {
  const startedAt = Date.now();
  return {
    callId: init.callId ?? crypto.randomUUID(),
    startedAt,
    deadlineAt: startedAt + budgetMs,
    stages: [],
    stopped: init.stopped ?? (() => false),
    ...(init.onStage === undefined ? {} : { onStage: init.onStage }),
  };
}

let stageCount = 0;

/** Throws a CallStoppedError if the client is no longer waiting. Call it before starting a further stage. */
export async function assertNotStopped(tracker: CallTracker): Promise<void> {
  if (await tracker.stopped()) {
    throw new CallStoppedError();
  }
}

/** Runs one model call as a stage and records how it went, whether it returns or throws. */
export async function runStage<T>(
  tracker: CallTracker,
  stage: StageName,
  model: string,
  work: () => Promise<ModelCallResult<T>>,
): Promise<ModelCallResult<T>> {
  const started = Date.now();
  const timing = () => ({ started_ms: started - tracker.startedAt, latency_ms: Date.now() - started });
  stageCount += 1;
  const id = stageCount;
  const ended = (status: StageStatus, code: string | null): void =>
    tracker.onStage?.({ phase: "ended", id, stage, status, error: code, wall_ms: Date.now() - started });
  tracker.onStage?.({ phase: "started", id, stage });
  try {
    const result = await work();
    ended("completed", null);
    tracker.stages.push({
      stage,
      model,
      model_served: result.model_version_served,
      provider_served: result.provider_served,
      status: "completed",
      error: null,
      ...timing(),
      attempts: result.attempts,
      prompt_tokens: result.usage.prompt_tokens,
      completion_tokens: result.usage.completion_tokens,
      reasoning_tokens: result.usage.reasoning_tokens,
      cost_usd: result.usage.cost_usd,
    });
    return result;
  } catch (error) {
    if (!(error instanceof ModelCallError)) {
      ended("failed", "internal_error");
      throw error;
    }
    ended(error.code === "timeout" ? "timed_out" : "failed", error.code);
    tracker.stages.push({
      stage,
      model,
      model_served: null,
      provider_served: null,
      status: error.code === "timeout" ? "timed_out" : "failed",
      error: error.code,
      ...timing(),
      attempts: error.attempts ?? null,
      prompt_tokens: error.usage?.prompt_tokens ?? null,
      completion_tokens: error.usage?.completion_tokens ?? null,
      reasoning_tokens: error.usage?.reasoning_tokens ?? null,
      cost_usd: error.usage?.cost_usd ?? null,
    });
    throw error;
  }
}

export type Settled<T> =
  | { readonly ok: true; readonly value: T }
  | { readonly ok: false; readonly error: unknown };

/**
 * Starts every piece of work at once and waits for all of them. Use it only
 * for stages that do not depend on each other. One failing does not stop the
 * others: each has been paid for, so each is allowed to finish.
 */
export async function runTogether<T>(work: readonly (() => Promise<T>)[]): Promise<Settled<T>[]> {
  const settled = await Promise.allSettled(work.map((start) => start()));
  return settled.map((item) =>
    item.status === "fulfilled" ? { ok: true, value: item.value } : { ok: false, error: item.reason },
  );
}

/** The sum of the costs that are known, or null when none is. */
export function totalCost(costs: readonly (number | null)[]): number | null {
  return costs.every((cost) => cost === null)
    ? null
    : costs.reduce<number>((sum, cost) => sum + (cost ?? 0), 0);
}
