import {
  abortAllDurableObjects,
  listDurableObjectIds,
  runDurableObjectAlarm,
  runInDurableObject,
} from "cloudflare:test";
import { env } from "cloudflare:workers";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import type { AccessSession } from "../src/access.ts";
import { parseUserConfig } from "../src/config/schema.ts";
import { collectJob, RefusedBeforeStart, startJob } from "../src/jobs/client.ts";
import {
  COLLECTED_GRACE_MS,
  type CollectRequest,
  type JobStore,
  jobRuntime,
  type StartRequest,
  type TicketRequest,
} from "../src/jobs/job.ts";
import { ownerKey } from "../src/jobs/log.ts";
import {
  deriveKeys,
  encodeTicket,
  newKey,
  openText,
  parseTicket,
  sameVerifier,
  sealText,
} from "../src/jobs/seal.ts";
import { computeStats, lostJobsWarning } from "../src/stats.ts";
import { JobError } from "../src/tools/failure.ts";
import { toolNamed } from "../src/tools/registry.ts";
import { type ToolContext, ToolInputError } from "../src/tools/shared.ts";
import { makeWorld, migrate, OTHER, OWNER, rpc, servedModel, signedIn, type World } from "./helpers.ts";

// Invented content. The model provider is faked in helpers.ts. Every piece of
// content carries MARK, so one search finds any of it where it must not be.
const MARK = "INVENTED";

/** The key part of a ticket (`ov1_<call id>_<key>`). The key is base64url, so it can hold `_` itself. */
function ticketKey(ticket: string): string {
  return ticket.slice(ticket.indexOf("_", "ov1_".length) + 1);
}

const QUESTION = `${MARK}-QUESTION which oven should the bakery buy?`;
const CLAUDE = `${MARK}-CLAUDE-ANSWER one large oven, because it is cheaper to run per loaf baked.`;
const SECOND =
  `${MARK}-SECOND-ANSWER two smaller ovens. If one fails the bakery keeps trading, and different ` +
  "products can bake at different temperatures at the same time.";
const RULING = `${MARK}-RULING redundancy matters more than running cost here.`;

function reply(model: string, provider: string, content: object): Response {
  return Response.json({
    model,
    provider,
    choices: [{ finish_reason: "stop", message: { content: JSON.stringify(content) } }],
    usage: { prompt_tokens: 50, completion_tokens: 120, cost: 0.01 },
  });
}

/** Answers as the second model or as the chairman, by which model the request names. */
function reviewReplies(init?: RequestInit): Response {
  const body = JSON.parse(String(init?.body)) as { model: string };
  if (body.model.startsWith("google/")) {
    return reply("google/gemini-4-neon-20260101", "Google", {
      answer: SECOND,
      claims: [{ claim: `${MARK} two ovens give redundancy.`, type: "judgement", confidence: 80 }],
      weakest_assumption: `${MARK} demand stays flat.`,
      opposing_case: `${MARK} one large oven is cheaper to run.`,
      would_change_my_mind: `${MARK} energy prices.`,
    });
  }
  return reply(servedModel(body.model), "Azure", {
    agreed_points: [`${MARK} both ovens would work.`],
    disagreements: [
      {
        issue: RULING,
        type: "judgement",
        position_a: `${MARK} one oven.`,
        position_b: `${MARK} two ovens.`,
        better_supported: "B",
        reason: RULING,
        needs_verification: false,
      },
    ],
    more_reliable_overall: "B",
    confidence: 70,
    open_questions: [`${MARK} how often does an oven fail?`],
  });
}

/** A model that answers only once `open()` is called. */
function gate(): { reply: (init?: RequestInit) => Promise<Response>; open: () => void } {
  let open: () => void = () => undefined;
  const opened = new Promise<void>((resolve) => {
    open = resolve;
  });
  return { reply: (init) => opened.then(() => reviewReplies(init)), open };
}

interface ToolCallResult {
  isError?: boolean;
  content: { type: string; text: string }[];
  structuredContent?: Record<string, unknown>;
}

async function tool(
  world: World,
  token: AccessSession,
  name: string,
  args: Record<string, unknown>,
): Promise<ToolCallResult> {
  const { message } = await rpc(world, token, "tools/call", { name, arguments: args });
  return message?.result as ToolCallResult;
}

function errorOf(result: ToolCallResult): Record<string, unknown> {
  expect(result.isError).toBe(true);
  return JSON.parse(result.content[0]?.text ?? "{}") as Record<string, unknown>;
}

const REVIEW = { question: QUESTION, claude_answer: CLAUDE, background: true };

function stubFor(callId: string) {
  return env.JOBS.get(env.JOBS.idFromName(callId));
}

/** One byte per character, so content hidden in a binary value would still read as text. */
function latin1(bytes: ArrayBuffer | Uint8Array): string {
  const view = bytes instanceof Uint8Array ? bytes : new Uint8Array(bytes);
  let text = "";
  for (const byte of view) {
    text += String.fromCharCode(byte);
  }
  return text;
}

function readable(value: unknown): string {
  if (value instanceof Uint8Array || value instanceof ArrayBuffer) {
    return latin1(value);
  }
  return JSON.stringify(value, (_key, item: unknown) =>
    item instanceof Uint8Array || item instanceof ArrayBuffer ? latin1(item) : item,
  );
}

/** Everything a job's object has in storage, as text, with binary values read byte for byte. */
async function storedText(callId: string): Promise<{ keys: string[]; text: string; alarm: number | null }> {
  return runInDurableObject(stubFor(callId), async (_instance, state) => {
    const entries = await state.storage.list();
    const parts = [...entries].map(([key, value]) => `${key}=${readable(value)}`);
    // The object keeps everything in the key-value store listed above. It has no table of its own
    // (the store's own table is the platform's, and cannot be read from here).
    const tables = state.storage.sql
      .exec<{ name: string }>(
        "SELECT name FROM sqlite_master WHERE type = 'table' AND name NOT LIKE '\\_cf\\_%' ESCAPE '\\'",
      )
      .toArray();
    expect(tables).toEqual([]);
    return { keys: [...entries.keys()], text: parts.join("\n"), alarm: await state.storage.getAlarm() };
  });
}

/** Every row of the call log and the step log, as text. */
async function loggedText(): Promise<string> {
  const tables = await Promise.all(
    ["calls", "call_stages", "job_steps"].map((name) => env.DB.prepare(`SELECT * FROM ${name}`).all()),
  );
  return JSON.stringify(tables.map((table) => table.results));
}

async function callRow(callId: string): Promise<Record<string, unknown>> {
  const row = await env.DB.prepare("SELECT * FROM calls WHERE call_id = ?1").bind(callId).first();
  return row ?? {};
}

async function steps(callId: string): Promise<{ step: string; status: string }[]> {
  const rows = await env.DB.prepare("SELECT step, status FROM job_steps WHERE call_id = ?1 ORDER BY seq")
    .bind(callId)
    .all<{ step: string; status: string }>();
  return rows.results;
}

const realFetch = jobRuntime.fetch;

function contextFor(world: World, principal: string, config: Record<string, unknown> = {}): ToolContext {
  return {
    config: parseUserConfig(JSON.stringify(config)),
    apiKey: "test-model-key",
    fetch: world.fetch,
    db: env.DB,
    principal,
    jobs: env.JOBS,
  };
}

type JobMethod = "start" | "collect" | "release";

/**
 * The job store, with one method of every job's object failing its first
 * `failures` calls, as a call to an object does when the platform resets it.
 */
function flaky(method: JobMethod, failures: number): { jobs: JobStore; calls: () => number } {
  let calls = 0;
  const guard = <A extends unknown[], R>(name: JobMethod, real: (...args: A) => R) => {
    return (...args: A): R | Promise<never> => {
      if (name !== method) {
        return real(...args);
      }
      calls += 1;
      return calls <= failures ? Promise.reject(new Error(`${MARK} the object was reset`)) : real(...args);
    };
  };
  const jobs = {
    idFromName: (name: string) => env.JOBS.idFromName(name),
    get: (id: DurableObjectId) => {
      const stub = env.JOBS.get(id);
      return {
        start: guard("start", (request: StartRequest) => stub.start(request)),
        collect: guard("collect", (request: CollectRequest) => stub.collect(request)),
        release: guard("release", (request: TicketRequest) => stub.release(request)),
      };
    },
  };
  return { jobs: jobs as unknown as JobStore, calls: () => calls };
}

describe("a background job", () => {
  let world: World;
  const token = signedIn();

  beforeEach(async () => {
    await migrate(env.DB);
    world = makeWorld({}, [OWNER, OTHER]);
    world.modelReply = reviewReplies;
    jobRuntime.fetch = world.fetch;
  });

  afterEach(async () => {
    jobRuntime.fetch = realFetch;
    // Stops any job a test left running.
    await abortAllDurableObjects();
  });

  it("returns a ticket at once, runs both model calls, and hands the review to get_review", async () => {
    const started = await tool(world, token, "full_review", REVIEW);
    expect(started.isError).toBeUndefined();
    expect(started.structuredContent).toMatchObject({
      status: "started",
      tool: "full_review",
      budget_s: 600,
    });
    expect(JSON.stringify(started)).not.toContain(MARK);
    const ticket = String(started.structuredContent?.ticket);
    const callId = String(started.structuredContent?.call_id);

    const collected = await tool(world, token, "get_review", { ticket });
    expect(collected.isError).toBeUndefined();
    expect(collected.structuredContent).toMatchObject({ status: "done", tool: "full_review" });
    const result = collected.structuredContent?.result as Record<string, unknown>;
    expect(result).toMatchObject({ call_id: callId, degraded: false, degraded_reason: null });
    expect(JSON.stringify(result)).toContain(SECOND);
    expect(JSON.stringify(result)).toContain(RULING);
    // The second model and then the chairman, each asked once.
    const asked = world.outbound.filter((request) => request.url.includes("openrouter.ai"));
    expect(
      asked.map(
        (request) => (JSON.parse(request.body) as { model: string }).model.replace("~", "").split("/")[0],
      ),
    ).toEqual(["google", "openai"]);
  });

  it("logs the job from start to end, with every step, and no content anywhere in the log", async () => {
    const started = await tool(world, token, "full_review", REVIEW);
    const ticket = String(started.structuredContent?.ticket);
    const callId = String(started.structuredContent?.call_id);
    await tool(world, token, "get_review", { ticket });

    const row = await callRow(callId);
    expect(row).toMatchObject({
      tool: "full_review",
      status: "completed",
      background: 1,
      error: null,
      budget_ms: 600_000,
      owner_key: await ownerKey(OWNER),
      n_disagreements: 1,
    });
    expect(row.collected_at).not.toBeNull();
    expect(row.finished_at).not.toBeNull();
    expect(await steps(callId)).toEqual([
      { step: "accept", status: "completed" },
      { step: "second", status: "completed" },
      { step: "chairman", status: "completed" },
      { step: "seal", status: "completed" },
      { step: "collect", status: "completed" },
    ]);
    const stages = await env.DB.prepare(
      "SELECT stage, status FROM call_stages WHERE call_id = ?1 ORDER BY seq",
    )
      .bind(callId)
      .all();
    expect(stages.results).toEqual([
      { stage: "second", status: "completed" },
      { stage: "chairman", status: "completed" },
    ]);
    const logged = await loggedText();
    expect(logged).not.toContain(MARK);
    expect(logged).not.toContain(ticket);
    expect(logged).not.toContain(ticketKey(ticket));
    expect(logged).not.toContain(OWNER);
  });

  it("never holds a question or an answer in storage: not while it runs, not once it has ended", async () => {
    const slow = gate();
    world.modelReply = slow.reply;
    const started = await tool(world, token, "full_review", REVIEW);
    const ticket = String(started.structuredContent?.ticket);
    const callId = String(started.structuredContent?.call_id);
    const key = parseTicket(ticket)?.key ?? new Uint8Array();

    // Running: the question and the answer are in memory, and storage has only the record.
    expect(await tool(world, token, "get_review", { ticket, wait_s: 0 })).toMatchObject({
      structuredContent: { status: "running", call_id: callId },
    });
    const running = await storedText(callId);
    expect(running.keys).toEqual(["job"]);
    expect(running.text).not.toContain(MARK);
    expect(running.text).not.toContain(latin1(key));
    expect(running.text).not.toContain(ticketKey(ticket));
    expect(running.text).not.toContain(OWNER);

    // Ended: the result is there, and it does not read as the result.
    slow.open();
    await runInDurableObject(stubFor(callId), () => undefined);
    const ctx = contextFor(world, OWNER);
    expect(await collectJob(ctx, ticket, 5000, () => false)).toMatchObject({ status: "done" });
    const ended = await storedText(callId);
    expect(ended.keys.sort()).toEqual(["job", "sealed"]);
    expect(ended.text).not.toContain(MARK);
    expect(ended.text).not.toContain("oven");
    expect(ended.text).not.toContain(latin1(key));
    expect(ended.text).not.toContain(ticketKey(ticket));
    expect(ended.alarm).not.toBeNull();
  });

  it("erases the result a minute after it has been collected, and hands it over again until then", async () => {
    const started = await tool(world, token, "full_review", REVIEW);
    const ticket = String(started.structuredContent?.ticket);
    const callId = String(started.structuredContent?.call_id);
    const collectedAt = Date.now();
    expect((await tool(world, token, "get_review", { ticket })).structuredContent?.status).toBe("done");

    // Still there, still only as ciphertext, and due to go within the minute: sooner than the expiry was.
    const waiting = await storedText(callId);
    expect(waiting.keys.sort()).toEqual(["job", "sealed"]);
    expect(waiting.text).not.toContain(MARK);
    expect(waiting.text).not.toContain(RULING);
    expect(waiting.alarm).toBeGreaterThanOrEqual(collectedAt + COLLECTED_GRACE_MS);
    expect(waiting.alarm).toBeLessThanOrEqual(Date.now() + COLLECTED_GRACE_MS);
    expect((await callRow(callId)).collected_at).not.toBeNull();

    // A caller whose reply never arrived asks once more. That does not push the erasure back.
    const second = await tool(world, token, "get_review", { ticket });
    expect(second.structuredContent?.status).toBe("done");
    expect(JSON.stringify(second.structuredContent)).toContain(RULING);
    expect((await storedText(callId)).alarm).toBe(waiting.alarm);
    expect((await steps(callId)).filter((row) => row.step === "collect")).toHaveLength(1);

    expect(await runDurableObjectAlarm(stubFor(callId))).toBe(true);
    expect(await storedText(callId)).toEqual({ keys: [], text: "", alarm: null });
    const again = errorOf(await tool(world, token, "get_review", { ticket }));
    expect(again.error).toBe("job_not_found");
    expect(JSON.stringify(again)).not.toContain(MARK);
    // It was collected, so its expiry is not an abandoned call.
    expect(await callRow(callId)).toMatchObject({ status: "completed" });
    expect((await steps(callId)).some((row) => row.step === "expire")).toBe(false);
  });

  it("never lets a collection keep a result past its expiry", async () => {
    const ctx = contextFor(world, OWNER, { jobs: { result_ttl_ms: 10_000 } });
    const { ticket, call_id: callId } = await startJob(ctx, toolNamed("full_review"), REVIEW_INPUT);
    expect(await collectJob(ctx, ticket, 5000, () => false)).toMatchObject({ status: "done" });
    const due = (await storedText(callId)).alarm;
    expect(await collectJob(ctx, ticket, 0, () => true)).toMatchObject({ status: "done" });
    expect((await storedText(callId)).alarm).toBe(due);
  });

  it("keeps the result for a caller that had gone when it was ready, until it expires", async () => {
    const ctx = contextFor(world, OWNER);
    const { ticket, call_id: callId } = await startJob(ctx, toolNamed("full_review"), REVIEW_INPUT);
    // The caller's connection had closed: the result is not marked as handed over.
    expect(await collectJob(ctx, ticket, 5000, () => false)).toMatchObject({ status: "done" });
    expect((await callRow(callId)).collected_at).toBeNull();
    // The same caller comes back and gets it.
    const second = await collectJob(ctx, ticket, 0, () => true);
    expect(second.status === "done" && second.payload.ok && JSON.stringify(second.payload.result)).toContain(
      RULING,
    );
    expect((await callRow(callId)).collected_at).not.toBeNull();
  });

  it("erases a result nobody collected when it expires, and logs the call as abandoned", async () => {
    const ctx = contextFor(world, OWNER);
    const { ticket, call_id: callId } = await startJob(ctx, toolNamed("full_review"), REVIEW_INPUT);
    expect(await collectJob(ctx, ticket, 5000, () => false)).toMatchObject({ status: "done" });
    expect((await storedText(callId)).keys.sort()).toEqual(["job", "sealed"]);

    expect(await runDurableObjectAlarm(stubFor(callId))).toBe(true);
    expect(await storedText(callId)).toEqual({ keys: [], text: "", alarm: null });
    await expect(collectJob(ctx, ticket, 0, () => true)).rejects.toMatchObject({ code: "job_not_found" });
    expect(await callRow(callId)).toMatchObject({ status: "abandoned", collected_at: null, cost_usd: 0.02 });
    expect((await steps(callId)).at(-1)).toEqual({ step: "expire", status: "completed" });
  });

  it("refuses a ticket presented by another signed-in account, and tells it nothing", async () => {
    const started = await tool(world, token, "full_review", REVIEW);
    const ticket = String(started.structuredContent?.ticket);
    const otherToken = signedIn(OTHER);

    const refused = errorOf(await tool(world, otherToken, "get_review", { ticket }));
    expect(refused.error).toBe("job_not_found");
    expect(JSON.stringify(refused)).not.toContain(MARK);
    // The refusal reads the same as a ticket for a job that never existed.
    const unknown = errorOf(
      await tool(world, otherToken, "get_review", {
        ticket: encodeTicket({ callId: crypto.randomUUID(), key: newKey() }),
      }),
    );
    expect(unknown).toEqual(refused);
    // The account that started the job still collects it.
    expect((await tool(world, token, "get_review", { ticket })).structuredContent?.status).toBe("done");
  });

  it("refuses a ticket with the right job and the wrong key, and one that is not a ticket", async () => {
    const started = await tool(world, token, "full_review", REVIEW);
    const callId = String(started.structuredContent?.call_id);
    const forged = encodeTicket({ callId, key: newKey() });
    expect(errorOf(await tool(world, token, "get_review", { ticket: forged })).error).toBe("job_not_found");
    for (const ticket of ["not-a-ticket", `ov1_${callId}_short`, `${forged}x`, `ov2${forged.slice(3)}`]) {
      expect(errorOf(await tool(world, token, "get_review", { ticket })).error).toBe("ticket_invalid");
    }
    // None of that disturbed the job.
    const ticket = String(started.structuredContent?.ticket);
    expect((await tool(world, token, "get_review", { ticket })).structuredContent?.status).toBe("done");
  });

  it("says a job is still running, with the steps done so far, and returns it once it ends", async () => {
    let secondDone = false;
    const slow = gate();
    world.modelReply = (init) => {
      const body = JSON.parse(String(init?.body)) as { model: string };
      if (body.model.startsWith("google/")) {
        secondDone = true;
        return reviewReplies(init);
      }
      return slow.reply(init);
    };
    const started = await tool(world, token, "full_review", REVIEW);
    const ticket = String(started.structuredContent?.ticket);
    await expect.poll(() => secondDone).toBe(true);
    const waiting = await tool(world, token, "get_review", { ticket, wait_s: 0 });
    expect(waiting.structuredContent).toMatchObject({ status: "running", steps_done: ["second"] });
    expect(JSON.stringify(waiting)).not.toContain(MARK);

    slow.open();
    expect((await tool(world, token, "get_review", { ticket })).structuredContent?.status).toBe("done");
  });

  it("reports a job whose memory was lost as lost, marks the unfinished step, and keeps nothing", async () => {
    world.modelReply = gate().reply;
    const ctx = contextFor(world, OWNER);
    const { ticket, call_id: callId } = await startJob(ctx, toolNamed("full_review"), REVIEW_INPUT);
    expect(await collectJob(ctx, ticket, 0, () => true)).toMatchObject({ status: "running" });
    await expect.poll(() => steps(callId)).toContainEqual({ step: "second", status: "started" });

    // The platform stops the object: what was in memory is gone.
    await abortAllDurableObjects();
    await expect(collectJob(ctx, ticket, 0, () => true)).rejects.toMatchObject({ code: "job_lost" });

    expect(await callRow(callId)).toMatchObject({ status: "failed", error: "job_lost", background: 1 });
    expect(await steps(callId)).toEqual([
      { step: "accept", status: "completed" },
      { step: "second", status: "lost" },
    ]);
    const left = await storedText(callId);
    expect(left.keys).toEqual(["job"]);
    expect(left.text).not.toContain(MARK);
    // The caller is told the same until the marker expires, and then there is nothing.
    await expect(collectJob(ctx, ticket, 0, () => true)).rejects.toMatchObject({ code: "job_lost" });
    expect(await runDurableObjectAlarm(stubFor(callId))).toBe(true);
    expect((await storedText(callId)).keys).toEqual([]);

    const stats = await computeStats(env.DB, 30, ctx.config.stats);
    expect(stats.background).toMatchObject({ jobs: 1, lost: 1, collected: 0, in_progress: 0 });
    expect(stats.background.steps.second).toMatchObject({ count: 1, lost: 1 });
    expect(stats.tools.full_review?.endings.failed).toBe(1);
    expect(stats.warnings.join("\n")).toContain("1 of 1 background jobs stopped before finishing");
    expect(stats.warnings.join("\n")).toContain("second 1");
  });

  it("asks a job's object once more when a call to it fails, and starts the job only once", async () => {
    const ctx = contextFor(world, OWNER);
    const starting = flaky("start", 1);
    const { ticket, call_id: callId } = await startJob(
      { ...ctx, jobs: starting.jobs },
      toolNamed("full_review"),
      REVIEW_INPUT,
    );
    expect(starting.calls()).toBe(2);

    const collecting = flaky("collect", 1);
    expect(await collectJob({ ...ctx, jobs: collecting.jobs }, ticket, 5000, () => false)).toMatchObject({
      status: "done",
    });
    expect(collecting.calls()).toBe(2);
    expect((await steps(callId)).filter((row) => row.step === "accept")).toHaveLength(1);
    expect(await callRow(callId)).toMatchObject({ status: "completed", background: 1 });
  });

  it("answers a repeat of the start it accepted with yes, and any other second start with no", async () => {
    world.modelReply = gate().reply;
    const ctx = contextFor(world, OWNER);
    const { ticket, call_id: callId } = await startJob(ctx, toolNamed("full_review"), REVIEW_INPUT);
    const key = parseTicket(ticket)?.key ?? new Uint8Array();
    const request = {
      callId,
      principal: OWNER,
      key,
      tool: "full_review" as const,
      input: REVIEW_INPUT,
      config: ctx.config,
    };
    expect(await stubFor(callId).start(request)).toBe(true);
    expect(await stubFor(callId).start({ ...request, key: newKey() })).toBe(false);
    expect(await stubFor(callId).start({ ...request, principal: OTHER })).toBe(false);
    expect((await steps(callId)).filter((row) => row.step === "accept")).toHaveLength(1);

    // Once the job is no longer in memory, a repeat is not a start: the job is lost, not run again.
    await abortAllDurableObjects();
    expect(await stubFor(callId).start(request)).toBe(false);
    await expect(collectJob(ctx, ticket, 0, () => true)).rejects.toMatchObject({ code: "job_lost" });
  });

  it("says so when a job cannot be reached, logs it, and hands the result over at the next try", async () => {
    const ctx = contextFor(world, OWNER);
    const { ticket, call_id: callId } = await startJob(ctx, toolNamed("full_review"), REVIEW_INPUT);
    expect(await collectJob(ctx, ticket, 5000, () => false)).toMatchObject({ status: "done" });

    const down = flaky("collect", 2);
    const failure = await collectJob({ ...ctx, jobs: down.jobs }, ticket, 0, () => true).catch(
      (error: unknown) => error,
    );
    expect(failure).toBeInstanceOf(JobError);
    expect(failure).toMatchObject({ code: "collect_failed" });
    expect((failure as Error).message).not.toContain(MARK);
    expect(down.calls()).toBe(2);
    expect(await steps(callId)).toContainEqual({ step: "collect", status: "failed" });
    expect(await loggedText()).not.toContain(MARK);

    // Nothing was changed: the same ticket collects the result.
    expect(await collectJob(ctx, ticket, 0, () => true)).toMatchObject({ status: "done" });
    const stats = await computeStats(env.DB, 30, ctx.config.stats);
    expect(stats.background.steps.collect).toMatchObject({ count: 2, failed: 1 });
  });

  it("logs a failed collection only for a job the caller started", async () => {
    const ctx = contextFor(world, OWNER);
    const { ticket, call_id: callId } = await startJob(ctx, toolNamed("full_review"), REVIEW_INPUT);
    const before = await steps(callId);

    const other = { ...contextFor(world, OTHER), jobs: flaky("collect", 2).jobs };
    await expect(collectJob(other, ticket, 0, () => true)).rejects.toMatchObject({ code: "collect_failed" });
    const forged = encodeTicket({ callId: crypto.randomUUID(), key: newKey() });
    const mine = { ...ctx, jobs: flaky("collect", 2).jobs };
    await expect(collectJob(mine, forged, 0, () => true)).rejects.toMatchObject({ code: "collect_failed" });

    expect(await steps(callId)).toEqual(before);
    const rows = await env.DB.prepare("SELECT COUNT(*) AS n FROM job_steps").first<{ n: number }>();
    expect(rows?.n).toBe(before.length);
  });

  it("hands over a result even when it cannot be marked as handed over, and still erases it", async () => {
    const ctx = contextFor(world, OWNER);
    const { ticket, call_id: callId } = await startJob(ctx, toolNamed("full_review"), REVIEW_INPUT);
    const stuck = flaky("release", 2);
    expect(await collectJob({ ...ctx, jobs: stuck.jobs }, ticket, 5000, () => true)).toMatchObject({
      status: "done",
    });
    expect(stuck.calls()).toBe(2);
    // Not marked, so it waits for its expiry, which erases it as it would any other.
    expect((await callRow(callId)).collected_at).toBeNull();
    expect((await storedText(callId)).keys.sort()).toEqual(["job", "sealed"]);
    expect(await runDurableObjectAlarm(stubFor(callId))).toBe(true);
    expect((await storedText(callId)).keys).toEqual([]);
  });

  it("hands back a failed job as the error a direct call gives, with no upstream text", async () => {
    world.modelReply = () => new Response(`${MARK} upstream detail`, { status: 500 });
    const started = await tool(world, token, "independent_view", { question: QUESTION, background: true });
    const ticket = String(started.structuredContent?.ticket);
    const callId = String(started.structuredContent?.call_id);
    const failed = errorOf(await tool(world, token, "get_review", { ticket }));
    expect(failed).toMatchObject({
      error: "upstream_error",
      call_id: callId,
      tool: "independent_view",
      status: "failed",
    });
    expect(JSON.stringify(failed)).not.toContain(MARK);
    expect(await callRow(callId)).toMatchObject({ status: "failed", error: "upstream_error", background: 1 });
    expect(await steps(callId)).toContainEqual({ step: "second", status: "failed" });
  });

  it("refuses at once a call its tool would refuse, starts no job and sends nothing", async () => {
    const guarded = makeWorld({ denylist: ["Zebra Plan"] });
    guarded.modelReply = reviewReplies;
    jobRuntime.fetch = guarded.fetch;
    const before = (await listDurableObjectIds(env.JOBS)).length;
    const refused = errorOf(
      await tool(guarded, token, "full_review", { ...REVIEW, context: `${MARK} the zebra plan` }),
    );
    expect(refused.error).toBe("denylist_match");
    expect(refused.ticket).toBeUndefined();
    expect(refused.status).toBe("failed");
    expect((await listDurableObjectIds(env.JOBS)).length).toBe(before);
    expect(guarded.outbound.filter((request) => request.url.includes("openrouter.ai"))).toEqual([]);
    expect(await callRow(String(refused.call_id))).toMatchObject({
      status: "failed",
      error: "denylist_match",
      background: 1,
    });
  });

  it("refuses `time_budget_s` on a background call", async () => {
    const refused = errorOf(await tool(world, token, "full_review", { ...REVIEW, time_budget_s: 30 }));
    expect(refused.error).toBe("invalid_input");
    expect(world.outbound.filter((request) => request.url.includes("openrouter.ai"))).toEqual([]);
  });

  it("caps the jobs one caller has running, and counts each caller separately", async () => {
    world.modelReply = gate().reply;
    const mine = contextFor(world, OWNER, { jobs: { max_running: 2 } });
    const theirs = contextFor(world, OTHER, { jobs: { max_running: 2 } });
    await startJob(mine, toolNamed("full_review"), REVIEW_INPUT);
    await startJob(mine, toolNamed("full_review"), REVIEW_INPUT);
    await expect(startJob(mine, toolNamed("full_review"), REVIEW_INPUT)).rejects.toMatchObject({
      code: "too_many_jobs",
    });
    await expect(startJob(theirs, toolNamed("full_review"), REVIEW_INPUT)).resolves.toMatchObject({
      status: "started",
    });
  });

  it("keeps to both limits when starts arrive together", async () => {
    world.modelReply = gate().reply;
    const codes = async (config: Record<string, unknown>, principal: string) =>
      (
        await Promise.all(
          Array.from({ length: 6 }, () =>
            startJob(contextFor(world, principal, config), toolNamed("full_review"), REVIEW_INPUT).then(
              (started) => started.status as string,
              (error: { code: string }) => error.code,
            ),
          ),
        )
      ).sort();
    expect(await codes({ jobs: { max_running: 2 } }, OWNER)).toEqual([
      "started",
      "started",
      ...Array(4).fill("too_many_jobs"),
    ]);
    expect(await codes({ jobs: { max_running: 10 }, caps: { max_calls_per_hour: 3 } }, OTHER)).toEqual([
      "started",
      "started",
      "started",
      ...Array(3).fill("too_many_calls"),
    ]);
  });

  it("starts no job when the log is missing or cannot be read, or when no job store is bound", async () => {
    const ctx = contextFor(world, OWNER);
    const { db: _db, ...noLog } = ctx;
    const { jobs: _jobs, ...noStore } = ctx;
    const { principal: _principal, ...nobody } = ctx;
    for (const broken of [noLog, noStore, nobody]) {
      await expect(startJob(broken, toolNamed("full_review"), REVIEW_INPUT)).rejects.toMatchObject({
        code: "background_unavailable",
      });
    }
    await env.DB.prepare("DROP TABLE calls").run();
    await expect(startJob(ctx, toolNamed("full_review"), REVIEW_INPUT)).rejects.toBeInstanceOf(JobError);
    expect(world.outbound.filter((request) => request.url.includes("openrouter.ai"))).toEqual([]);
  });

  it("refuses input that does not fit the tool's schema, before a job and again inside one", async () => {
    const ctx = contextFor(world, OWNER);
    const input = { ...REVIEW_INPUT, surprise: MARK };
    const refused = await startJob(ctx, toolNamed("full_review"), input).catch((error: unknown) => error);
    expect(refused).toBeInstanceOf(ToolInputError);
    expect(refused).not.toBeInstanceOf(RefusedBeforeStart);

    // The job does not take its caller's word for it: handed the same input directly, it fails the same way.
    const callId = crypto.randomUUID();
    const key = newKey();
    const request = { principal: OWNER, key };
    const stub = stubFor(callId);
    expect(await stub.start({ ...request, callId, tool: "full_review", input, config: ctx.config })).toBe(
      true,
    );
    const reply = await stub.collect({ ...request, waitMs: 5000 });
    expect(reply.status === "done" && JSON.parse(reply.payload)).toMatchObject({
      ok: false,
      failure: { error: "invalid_input" },
    });
    expect(reply.status === "done" && reply.payload).not.toContain(MARK);
    expect(world.outbound.filter((sent) => sent.url.includes("openrouter.ai"))).toEqual([]);
  });

  it("starts one job per object and no more", async () => {
    world.modelReply = gate().reply;
    const ctx = contextFor(world, OWNER);
    const callId = crypto.randomUUID();
    const start = { principal: OWNER, key: newKey(), callId, config: ctx.config };
    const stub = stubFor(callId);
    expect(await stub.start({ ...start, tool: "full_review", input: REVIEW_INPUT })).toBe(true);
    // A second job is refused. (A repeat of the same start is answered yes and starts nothing: see above.)
    expect(await stub.start({ ...start, key: newKey(), tool: "challenge", input: REVIEW_INPUT })).toBe(false);
    expect((await steps(callId)).filter((row) => row.step === "accept")).toHaveLength(1);
  });

  it("runs the other model-calling tools in the background too", async () => {
    const started = await tool(world, token, "independent_view", {
      question: QUESTION,
      lens: "cfo",
      background: true,
    });
    const ticket = String(started.structuredContent?.ticket);
    const collected = await tool(world, token, "get_review", { ticket });
    expect(collected.structuredContent).toMatchObject({ status: "done", tool: "independent_view" });
    expect(collected.structuredContent?.result).toMatchObject({ lens: "cfo", empty_answer: false });
  });
});

const REVIEW_INPUT = { question: QUESTION, claude_answer: CLAUDE };

describe("stats for background jobs", () => {
  it("reads a job that never recorded an end as lost, once it is older than its budget", async () => {
    await migrate(env.DB);
    const insert = (callId: string, minutesAgo: number) =>
      env.DB.batch([
        env.DB.prepare(
          `INSERT INTO calls (call_id, timestamp, tool, prompt_version, status, budget_ms, background, owner_key)
           VALUES (?1, ?2, 'full_review', '1', 'started', 600000, 1, ?3)`,
        ).bind(callId, new Date(Date.now() - minutesAgo * 60_000).toISOString(), "0".repeat(32)),
        env.DB.prepare(
          `INSERT INTO job_steps (call_id, seq, step, status, started_at) VALUES (?1, 0, 'seal', 'started', ?2)`,
        ).bind(callId, new Date().toISOString()),
      ]);
    await insert(crypto.randomUUID(), 30);
    await insert(crypto.randomUUID(), 5);
    const stats = await computeStats(env.DB, 30, parseUserConfig(undefined).stats);
    expect(stats.background).toMatchObject({ jobs: 2, lost: 1, in_progress: 1 });
    expect(stats.background.steps.seal).toMatchObject({ count: 2, lost: 1 });
    expect(stats.tools.full_review?.endings).toMatchObject({ failed: 1, in_progress: 1, abandoned: 0 });
    expect(stats.warnings.join("\n")).toContain("seal 1");
  });

  it("says nothing when no job was lost", () => {
    expect(
      lostJobsWarning({ jobs: 4, collected: 4, uncollected: 0, lost: 0, in_progress: 0, steps: {} }),
    ).toBeNull();
  });
});

describe("a ticket and its keys", () => {
  const callId = "0b0e7c3a-52f4-4d0e-9a51-0d2b0f6f7a11";

  it("survives being written out and read back", () => {
    const key = newKey();
    const ticket = encodeTicket({ callId, key });
    expect(ticket).toMatch(/^ov1_[0-9a-f-]{36}_[A-Za-z0-9_-]{43}$/);
    expect(parseTicket(` ${ticket}\n`)).toEqual({ callId, key });
  });

  it("is refused when it is anything but exactly a ticket", () => {
    const ticket = encodeTicket({ callId, key: newKey() });
    for (const bad of [
      "",
      "ov1",
      ticket.slice(0, -1),
      `${ticket}A`,
      ticket.toUpperCase(),
      ticket.replace("_", "-"),
    ]) {
      expect(parseTicket(bad)).toBeNull();
    }
  });

  it("opens a result only with the same key, job and account that sealed it", async () => {
    const key = newKey();
    const keys = await deriveKeys(key, callId, "4242");
    const sealed = await sealText(keys, callId, QUESTION);
    expect(latin1(sealed)).not.toContain(MARK);
    expect(await openText(keys, callId, sealed)).toBe(QUESTION);

    const otherAccount = await deriveKeys(key, callId, "777");
    const otherJob = await deriveKeys(key, crypto.randomUUID(), "4242");
    const otherKey = await deriveKeys(newKey(), callId, "4242");
    for (const wrong of [otherAccount, otherJob, otherKey]) {
      expect(sameVerifier(wrong.verifier, keys.verifier)).toBe(false);
      expect(await openText(wrong, callId, sealed)).toBeNull();
    }
    // Bound to its job: the same key does not open it under another job's ID.
    expect(await openText(keys, crypto.randomUUID(), sealed)).toBeNull();
    const changed = sealed.slice();
    changed[changed.length - 1] = (changed[changed.length - 1] ?? 0) ^ 1;
    expect(await openText(keys, callId, changed)).toBeNull();
  });

  it("seals the same text differently each time", async () => {
    const keys = await deriveKeys(newKey(), callId, "4242");
    const [a, b] = await Promise.all([sealText(keys, callId, QUESTION), sealText(keys, callId, QUESTION)]);
    expect(latin1(a ?? new Uint8Array())).not.toBe(latin1(b ?? new Uint8Array()));
  });

  it("stores a check value that is neither the key nor the sealing key", async () => {
    const key = newKey();
    const keys = await deriveKeys(key, callId, "4242");
    expect(keys.verifier.byteLength).toBe(32);
    expect(latin1(keys.verifier)).not.toBe(latin1(key));
    expect(keys.seal.extractable).toBe(false);
  });
});
