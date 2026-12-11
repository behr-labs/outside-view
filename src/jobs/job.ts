// A background job: one Durable Object runs one call's model calls after the
// caller has gone, and holds the result until the caller collects it.
//
// Why it exists: some clients give up on a tool call after about a minute,
// and a review at high effort takes longer. A call made with `background`
// returns a ticket at once; the work happens here, in an alarm handler, which
// the platform lets run for up to 15 minutes; `get_review` collects the result.
//
// What is where:
// - In memory only, for as long as the job runs: the question and answers,
//   the configuration, and the key derived from the ticket. None of it is
//   written to storage. If the object's memory is lost, the job is lost and
//   is reported as such. It is never resumed, because there is nothing to
//   resume it from.
// - In this object's storage: a small record (the job's ID, its state, a
//   check value for the ticket, times) and, once the work is done, the result
//   encrypted with a key that only the ticket holds (see seal.ts). Storage
//   never holds a question or an answer in a form this server can read, and
//   never the key: the platform can restore deleted storage for 30 days
//   (point-in-time recovery), so what is written once has to be safe to keep.
// - In D1: metadata rows, as for every call (log.ts), and a row per step.
//
// When the result goes: a minute after it has been handed to its caller
// (`release`), or when the alarm fires `result_ttl_ms` after the work ended,
// whichever comes first. The alarm erases everything this object stores. The
// minute is there because an open connection is not proof that a reply
// arrived: a caller that never received it can ask once more. A job found
// dead leaves only its record, marked "lost", until its alarm, so that its
// caller is told what happened.
//
// Security invariants this file must keep: nothing here writes to the
// console; no error text from a model, a provider or a parser leaves this
// object (results and failures are fixed shapes and codes); every reply to
// a ticket that does not check out is the same `not_found`.

import { DurableObject } from "cloudflare:workers";
import type { UserConfig } from "../config/schema.ts";
import { type Ending, finishCall } from "../log.ts";
import { describeFailure, endingOf, type Failure } from "../tools/failure.ts";
import { type ModelToolName, toolNamed } from "../tools/registry.ts";
import type { ToolContext } from "../tools/shared.ts";
import { newTracker, type StageEvent } from "../tools/stages.ts";
import {
  type JobStep,
  markCollected,
  markLost,
  markUncollected,
  stepDone,
  stepEnded,
  stepStarted,
} from "./log.ts";
import { deriveKeys, type JobKeys, openText, sameVerifier, sealText } from "./seal.ts";

/**
 * What a job uses to reach the network. Production code never changes it.
 * Tests replace `fetch`, because a Durable Object cannot be handed a function.
 */
export const jobRuntime: { fetch: typeof fetch } = {
  fetch: (input, init) => fetch(input, init),
};

export interface StartRequest {
  readonly callId: string;
  /** Who is starting the job. Bound into the result's key, never stored. */
  readonly principal: string;
  /** The ticket's key. Held in memory while the job runs, never stored. */
  readonly key: Uint8Array;
  readonly tool: ModelToolName;
  /** The tool's input, as the caller gave it. Checked again against the tool's schema before it is used. */
  readonly input: unknown;
  readonly config: UserConfig;
}

export interface TicketRequest {
  readonly principal: string;
  readonly key: Uint8Array;
}

export interface CollectRequest extends TicketRequest {
  /** How long to wait for a job that is still running before saying so. */
  readonly waitMs: number;
}

export type CollectReply =
  /** No job here for this ticket and this account. The same reply whatever the reason. */
  | { readonly status: "not_found" }
  | { readonly status: "running"; readonly elapsed_ms: number; readonly steps_done: readonly string[] }
  /** The job's memory was gone before it finished. Nothing was kept. */
  | { readonly status: "lost" }
  /** The decrypted result: a `JobPayload` as JSON. */
  | { readonly status: "done"; readonly payload: string };

/** What is sealed when a job ends: the tool's result, or how it failed. */
export type JobPayload =
  | { readonly ok: true; readonly tool: ModelToolName; readonly result: object }
  | {
      readonly ok: false;
      readonly tool: ModelToolName;
      readonly failure: Failure;
      readonly status: Ending["status"];
    };

export type JobStore = DurableObjectNamespace<ReviewJob>;

/** The whole of what storage holds about a job, apart from the sealed result. No content. */
interface JobRecord {
  readonly call_id: string;
  /** "collected": the result has been handed over and waits out its last minute. */
  readonly state: "accepted" | "running" | "sealed" | "collected" | "lost";
  /** Recognises the ticket and the account. Opens nothing. */
  readonly verifier: Uint8Array;
  readonly created_at: number;
  readonly result_ttl_ms: number;
}

/** What a running job needs and storage never sees. */
interface Live {
  readonly tool: ModelToolName;
  readonly input: unknown;
  readonly config: UserConfig;
  readonly keys: JobKeys;
  /** The steps that have ended, for a caller who asks how far the job is. Names only. */
  readonly stepsDone: string[];
  /** Settles when the job has ended, however it ended. */
  readonly done: Promise<void>;
  readonly finish: () => void;
}

const RECORD = "job";
const SEALED = "sealed";
/** The longest one collect call waits, whatever it asks for. */
const MAX_WAIT_MS = 50_000;
/** How long a result stays after it was handed over, for a caller whose reply never arrived. */
export const COLLECTED_GRACE_MS = 60_000;

/** True when the job has ended and its encrypted result is in storage. */
function hasResult(record: JobRecord): boolean {
  return record.state === "sealed" || record.state === "collected";
}

// The Worker reaches this object over RPC, where every public method can be
// called. `start`, `collect` and `release` are the whole of that surface;
// everything else is `#private`, which the runtime enforces (TypeScript's
// `private` is only a compile-time check).
export class ReviewJob extends DurableObject<Env> {
  #live: Live | undefined;

  /**
   * Accepts a job and schedules its work. Returns false if this object
   * already has another job, or one that is no longer in memory. A repeat of
   * the start it accepted (the same ticket key and account, while the job is
   * still in memory) is answered true and starts nothing: the Worker repeats
   * a start whose answer never reached it.
   */
  async start(request: StartRequest): Promise<boolean> {
    const began = Date.now();
    const { storage } = this.ctx;
    const existing = await storage.get<JobRecord>(RECORD);
    if (existing !== undefined) {
      return this.#live !== undefined && (await this.#keysFor(existing, request)) !== null;
    }
    if (this.#live !== undefined) {
      return false;
    }
    const keys = await deriveKeys(request.key, request.callId, request.principal);
    let finish: () => void = () => undefined;
    const done = new Promise<void>((resolve) => {
      finish = resolve;
    });
    this.#live = {
      tool: request.tool,
      input: request.input,
      config: request.config,
      keys,
      stepsDone: [],
      done,
      finish,
    };
    const record: JobRecord = {
      call_id: request.callId,
      state: "accepted",
      verifier: keys.verifier,
      created_at: began,
      result_ttl_ms: request.config.jobs.result_ttl_ms,
    };
    await storage.put(RECORD, record);
    // The work runs in the alarm handler: the platform lets one run for 15
    // minutes, which no request to this object is promised.
    await storage.setAlarm(Date.now());
    await stepDone(this.env.DB, request.callId, "accept", "completed", null, Date.now() - began);
    return true;
  }

  /**
   * Returns the result if the job has ended, waiting up to `waitMs` for one
   * that has not. Reading a result does not erase it: `release` and the alarm
   * do, so a caller whose connection dropped while this reply was on its way
   * can ask again.
   */
  async collect(request: CollectRequest): Promise<CollectReply> {
    const { storage } = this.ctx;
    const record = await storage.get<JobRecord>(RECORD);
    const keys = await this.#keysFor(record, request);
    if (record === undefined || keys === null) {
      return { status: "not_found" };
    }
    if (record.state === "lost") {
      return { status: "lost" };
    }
    if (!hasResult(record)) {
      const live = this.#live;
      if (live === undefined) {
        // The record says the job is running, and nothing in memory is running it.
        await this.#lose(record);
        return { status: "lost" };
      }
      await waitFor(live.done, Math.min(Math.max(request.waitMs, 0), MAX_WAIT_MS));
      const after = await storage.get<JobRecord>(RECORD);
      if (after === undefined || after.state === "lost") {
        return { status: "lost" };
      }
      if (!hasResult(after)) {
        return {
          status: "running",
          elapsed_ms: Date.now() - record.created_at,
          steps_done: [...live.stepsDone],
        };
      }
    }
    const sealed = await storage.get<Uint8Array>(SEALED);
    const payload = sealed === undefined ? null : await openText(keys, record.call_id, sealed);
    if (payload === null) {
      // The ticket checked out but the result does not open: it is unusable. Unreachable in practice.
      await this.#lose(record);
      return { status: "lost" };
    }
    return { status: "done", payload };
  }

  /**
   * Records that a result was handed to its caller and brings its erasure
   * forward to a minute from now, never later than it was already due. Does
   * nothing for any other ticket or state, so it cannot be used to keep a
   * result for longer.
   */
  async release(request: TicketRequest): Promise<void> {
    const { storage } = this.ctx;
    const record = await storage.get<JobRecord>(RECORD);
    if (
      record === undefined ||
      record.state !== "sealed" ||
      (await this.#keysFor(record, request)) === null
    ) {
      return;
    }
    const due = await storage.getAlarm();
    const soon = Date.now() + COLLECTED_GRACE_MS;
    await storage.put(RECORD, { ...record, state: "collected" } satisfies JobRecord);
    await storage.setAlarm(due === null ? soon : Math.min(due, soon));
    await markCollected(this.env.DB, record.call_id);
    await stepDone(this.env.DB, record.call_id, "collect", "completed", null, 0);
  }

  override async alarm(): Promise<void> {
    const record = await this.ctx.storage.get<JobRecord>(RECORD);
    if (record === undefined) {
      return;
    }
    if (record.state === "sealed") {
      // Nobody collected the result in time.
      await markUncollected(this.env.DB, record.call_id);
      await stepDone(this.env.DB, record.call_id, "expire", "completed", null, 0);
      await this.#erase();
      return;
    }
    if (record.state === "collected" || record.state === "lost") {
      await this.#erase();
      return;
    }
    const live = this.#live;
    if (record.state === "accepted" && live !== undefined) {
      await this.#work(record, live);
      return;
    }
    // The alarm fired again for a job that had started (the platform retries
    // a handler that did not finish), or for one whose memory has gone.
    await this.#lose(record);
  }

  /** The keys for a ticket, or null when it is not this job's ticket presented by this job's account. */
  async #keysFor(record: JobRecord | undefined, request: TicketRequest): Promise<JobKeys | null> {
    if (record === undefined || !(request.key instanceof Uint8Array)) {
      return null;
    }
    const keys = await deriveKeys(request.key, record.call_id, request.principal);
    return sameVerifier(keys.verifier, record.verifier) ? keys : null;
  }

  /** Runs the job's tool, seals what came of it, and writes the log. Never throws. */
  async #work(record: JobRecord, live: Live): Promise<void> {
    const { storage } = this.ctx;
    const db = this.env.DB;
    const callId = record.call_id;
    const budget = live.config.jobs.budget_ms;
    const writes: Promise<unknown>[] = [];
    const steps = new Map<number, Promise<number | null>>();
    const onStage = (event: StageEvent): void => {
      if (event.phase === "started") {
        steps.set(event.id, stepStarted(db, callId, event.stage));
        return;
      }
      live.stepsDone.push(event.stage);
      const started = steps.get(event.id) ?? Promise.resolve(null);
      writes.push(
        started.then((seq) => stepEnded(db, callId, seq, event.status, event.error, event.wall_ms)),
      );
    };
    const tracker = newTracker(budget, { callId, onStage });
    const tool = toolNamed(live.tool);

    let payload: JobPayload;
    let ending: Omit<Ending, "latency_ms" | "stages">;
    try {
      await storage.put(RECORD, { ...record, state: "running" } satisfies JobRecord);
      const context: ToolContext = {
        config: live.config,
        apiKey: this.env.OPENROUTER_API_KEY,
        fetch: jobRuntime.fetch,
        db,
        // No client is waiting on any one request: the job's deadline is the limit.
        callTimeoutMs: budget,
      };
      const result = await tool.run(tool.parse(live.input), context, tracker);
      ending = { status: "completed", error: null, degraded: null, ...tool.describe(result) };
      payload = { ok: true, tool: live.tool, result };
    } catch (error) {
      ending = { ...endingOf(error), degraded: null, row: null };
      payload = { ok: false, tool: live.tool, failure: describeFailure(error), status: ending.status };
    }

    // Sealing is where this object does its own computing, so it is a step of its own in the log.
    const sealStarted = Date.now();
    const sealStep = await stepStarted(db, callId, "seal" satisfies JobStep);
    let sealedOk = false;
    try {
      const sealed = await sealText(live.keys, callId, JSON.stringify(payload));
      // If the job was declared lost while it ran, nothing more is stored for it.
      if (this.#live === live) {
        await storage.put(SEALED, sealed);
        await storage.put(RECORD, { ...record, state: "sealed" } satisfies JobRecord);
        await storage.setAlarm(Date.now() + record.result_ttl_ms);
        sealedOk = true;
      }
    } catch {
      // Reported below, by code only.
    }
    if (this.#live !== live) {
      return;
    }
    this.#live = undefined;
    live.finish();
    await stepEnded(
      db,
      callId,
      sealStep,
      sealedOk ? "completed" : "failed",
      sealedOk ? null : "internal_error",
      Date.now() - sealStarted,
    );
    await Promise.allSettled(writes);
    await finishCall(db, callId, {
      ...(sealedOk ? ending : { status: "failed", error: "internal_error", degraded: null, row: null }),
      latency_ms: Date.now() - tracker.startedAt,
      stages: tracker.stages,
    });
    if (!sealedOk) {
      // Nothing can be collected: do not leave a record that says a job is running.
      await this.#erase();
    }
  }

  /**
   * Records a job found dead. What is left is its record, marked "lost" so
   * that its caller is told, and erased when the alarm next fires.
   */
  async #lose(record: JobRecord): Promise<void> {
    const { storage } = this.ctx;
    const live = this.#live;
    this.#live = undefined;
    await storage.delete(SEALED);
    await storage.put(RECORD, { ...record, state: "lost" } satisfies JobRecord);
    await storage.setAlarm(Date.now() + record.result_ttl_ms);
    live?.finish();
    await markLost(this.env.DB, record.call_id);
  }

  async #erase(): Promise<void> {
    await this.ctx.storage.deleteAlarm();
    await this.ctx.storage.deleteAll();
  }
}

/** Waits for the promise or for the time, whichever is first. */
async function waitFor(promise: Promise<void>, ms: number): Promise<void> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  const timeout = new Promise<void>((resolve) => {
    timer = setTimeout(resolve, ms);
  });
  try {
    await Promise.race([promise, timeout]);
  } finally {
    clearTimeout(timer);
  }
}
