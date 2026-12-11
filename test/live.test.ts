// The live check (scripts/live.ts), run here against the Worker's own code:
// the same sign-in requests and the same checks, with the network, the clock
// and the model provider replaced. Everything is invented.

import { abortAllDurableObjects, listDurableObjectIds, runDurableObjectAlarm } from "cloudflare:test";
import { env } from "cloudflare:workers";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { CLIENT_PRESETS } from "../scripts/lib/client-record.ts";
import {
  type CheckResult,
  checkHealth,
  checkSignedIn,
  checkSignedOut,
  checkSignInRequired,
  describeResult,
  ERASE_AFTER_MS,
  type Http,
  type LiveDeps,
  QUESTION,
  readMessage,
  withAnotherKey,
} from "../scripts/lib/live-checks.ts";
import {
  authorizeUrl,
  challengeFor,
  readCallback,
  readTokens,
  revocationRequest,
  ServerAddressError,
  type SignIn,
  serverOrigin,
  type Tokens,
  tokenRequest,
} from "../scripts/lib/live-oauth.ts";
import { s256 } from "../src/github.ts";
import { COLLECTED_GRACE_MS, jobRuntime } from "../src/jobs/job.ts";
import { parseTicket } from "../src/jobs/seal.ts";
import {
  ALLOWED_ID,
  call,
  cookieHeader,
  createClient,
  decide,
  makeWorld,
  migrate,
  ORIGIN,
  type World,
} from "./helpers.ts";

const MARK = "INVENTED";
const ANSWER =
  `${MARK}-ANSWER two smaller ovens. If one fails the bakery keeps trading, and different ` +
  "products can bake at different temperatures at the same time.";
const REDIRECT = "http://127.0.0.1:49152/callback";
const CHECKS = [
  "the tool list has get_review and `background`",
  "a background call returns a ticket at once",
  "get_review hands over the result",
  "the result is handed over once more within the minute",
  "a ticket with the wrong key gets nothing",
  "the result is erased a minute after it was collected",
  "the job is in the log",
];

function modelAnswers(): Response {
  return Response.json({
    model: "google/gemini-4-neon-20260101",
    provider: "Google",
    choices: [
      {
        finish_reason: "stop",
        message: {
          content: JSON.stringify({
            answer: ANSWER,
            claims: [{ claim: `${MARK} two ovens give redundancy.`, type: "judgement", confidence: 80 }],
            weakest_assumption: `${MARK} demand stays flat.`,
            opposing_case: `${MARK} one large oven is cheaper to run.`,
            would_change_my_mind: `${MARK} energy prices.`,
          }),
        },
      },
    ],
    usage: { prompt_tokens: 50, completion_tokens: 120, cost: 0.01 },
  });
}

/** Runs the alarm of every job's object: what the platform does when an erasure falls due. */
async function runJobAlarms(): Promise<void> {
  for (const id of await listDurableObjectIds(env.JOBS)) {
    await runDurableObjectAlarm(env.JOBS.get(id));
  }
}

interface Run {
  readonly deps: LiveDeps;
  readonly results: CheckResult[];
  readonly notes: string[];
  /** Every request body the checks sent, as text. */
  readonly sent: string[];
}

/** The check's surroundings: requests go to the Worker's code, and a long sleep lets erasures fall due. */
function runFor(world: World, options: { erase?: boolean; http?: (real: Http) => Http } = {}): Run {
  const results: CheckResult[] = [];
  const notes: string[] = [];
  const sent: string[] = [];
  let skipped = 0;
  const real: Http = (path, init) => {
    sent.push(typeof init.body === "string" ? init.body : "");
    return call(world, path, init);
  };
  return {
    results,
    notes,
    sent,
    deps: {
      http: options.http === undefined ? real : options.http(real),
      sleep: async (ms) => {
        skipped += ms;
        if (ms >= ERASE_AFTER_MS && options.erase !== false) {
          await runJobAlarms();
        }
      },
      now: () => Date.now() + skipped,
      report: (result) => results.push(result),
      note: (text) => notes.push(text),
    },
  };
}

/** Signs in the way scripts/live.ts does, with its own requests, and a person's part played by the test. */
async function signInAsTheCheck(world: World): Promise<{ clientId: string; tokens: Tokens }> {
  const preset = CLIENT_PRESETS.live;
  if (preset === undefined) {
    throw new Error("the live preset is missing");
  }
  const client = await createClient(world, preset);
  const request: SignIn = {
    origin: ORIGIN,
    clientId: client.clientId,
    redirectUri: REDIRECT,
    state: "invented-state-0001",
    verifier: "invented-verifier-".padEnd(64, "v"),
  };
  const path = (await authorizeUrl(request)).slice(ORIGIN.length);
  const page = await call(world, path);
  expect(page.status).toBe(200);
  const html = await page.text();
  expect(html).toContain("an app on your computer");
  const consent = {
    path,
    page,
    html,
    token: /name="token" value="([^"]+)"/.exec(html)?.[1] ?? "",
    cookies: cookieHeader([page]),
  };
  const toGitHub = await decide(world, consent, "approve");
  const githubState = new URL(toGitHub.headers.get("location") ?? "").searchParams.get("state") ?? "";
  const back = await call(world, `/callback?code=test-github-code&state=${encodeURIComponent(githubState)}`, {
    headers: { cookie: cookieHeader([page, toGitHub]) },
  });
  const location = back.headers.get("location") ?? "";
  expect(location.startsWith(`${REDIRECT}?`)).toBe(true);
  const callback = readCallback(location.slice("http://127.0.0.1:49152".length), request.state);
  if (callback.kind !== "code") {
    throw new Error(`the sign-in came back as ${callback.kind}`);
  }
  const response = await call(world, "/token", {
    method: "POST",
    headers: { "content-type": "application/x-www-form-urlencoded" },
    body: tokenRequest(request, callback.code).toString(),
  });
  const tokens = readTokens(await response.json());
  if (tokens === null) {
    throw new Error(`token exchange failed: ${response.status}`);
  }
  return { clientId: client.clientId, tokens };
}

describe("the live check, against the Worker's own code", () => {
  const realFetch = jobRuntime.fetch;
  let world: World;

  beforeEach(async () => {
    await migrate(env.DB);
    world = makeWorld({ allowed_github_ids: [ALLOWED_ID] });
    world.modelReply = modelAnswers;
    jobRuntime.fetch = world.fetch;
  });

  afterEach(async () => {
    jobRuntime.fetch = realFetch;
    await abortAllDurableObjects();
  });

  it("passes every check on a healthy server, and reports no content, ticket or token", async () => {
    const run = runFor(world);
    expect(await checkHealth(run.deps)).toEqual({ ok: true, commit: undefined });
    expect(await checkSignInRequired(run.deps)).toBe(true);
    const { clientId, tokens } = await signInAsTheCheck(world);
    expect(tokens.refreshToken).toBeDefined();

    await checkSignedIn(run.deps, tokens.accessToken);
    expect(run.results.filter((result) => !result.ok)).toEqual([]);
    expect(run.results.map((result) => result.check)).toEqual([
      "the server answers",
      "a call without sign-in is refused",
      ...CHECKS,
    ]);
    expect(run.results.find((result) => result.check === "get_review hands over the result")).toMatchObject({
      polls: 1,
      model: "google/gemini-4-neon",
      provider_served: "Google",
      effort: "low",
      empty_answer: false,
    });

    // One model call, with the fixed question and nothing else of ours.
    const asked = world.outbound.filter((request) => request.url.includes("openrouter.ai"));
    expect(asked).toHaveLength(1);
    expect(asked[0]?.body).toContain(QUESTION);

    // The sign-in is ended on the server, and its token then opens nothing.
    const revoked = await call(world, "/token", {
      method: "POST",
      headers: { "content-type": "application/x-www-form-urlencoded" },
      body: revocationRequest(clientId, tokens).toString(),
    });
    expect(revoked.status).toBe(200);
    expect(await checkSignedOut(run.deps, tokens.accessToken)).toBe(true);

    const reported = JSON.stringify([run.results, run.notes]);
    expect(reported).not.toContain(MARK);
    expect(reported).not.toContain("ov1_");
    expect(reported).not.toContain(tokens.accessToken);
    expect(reported).not.toContain(String(tokens.refreshToken));
    expect(reported).not.toContain("bakery");
  });

  it("says so when a signed-in token is still accepted after it should have been ended", async () => {
    const run = runFor(world);
    const { tokens } = await signInAsTheCheck(world);
    expect(await checkSignedOut(run.deps, tokens.accessToken)).toBe(false);
    expect(run.results[0]?.problem).toBe("the revoked sign-in was answered HTTP 200, not 401");
  });

  it("fails the collection when the model gives nothing, and still checks the wrong key and the log", async () => {
    world.modelReply = () => Response.json({ error: { code: 500 } }, { status: 500 });
    const run = runFor(world);
    const { tokens } = await signInAsTheCheck(world);
    await checkSignedIn(run.deps, tokens.accessToken);
    const byCheck = new Map(run.results.map((result) => [result.check, result]));
    expect(byCheck.get("a background call returns a ticket at once")?.ok).toBe(true);
    expect(byCheck.get("get_review hands over the result")).toMatchObject({ ok: false });
    expect(String(byCheck.get("get_review hands over the result")?.problem)).toMatch(
      /^the job handed over no result \([a-z_]+\)$/,
    );
    expect(byCheck.get("the result is erased a minute after it was collected")?.problem).toBe(
      "not run: no result was collected",
    );
    expect(byCheck.get("a ticket with the wrong key gets nothing")?.ok).toBe(true);
    expect(byCheck.get("the job is in the log")?.ok).toBe(true);
  });

  it("fails when a result is still handed over after its minute", async () => {
    const run = runFor(world, { erase: false });
    const { tokens } = await signInAsTheCheck(world);
    await checkSignedIn(run.deps, tokens.accessToken);
    const erased = run.results.find(
      (result) => result.check === "the result is erased a minute after it was collected",
    );
    expect(erased?.ok).toBe(false);
    expect(String(erased?.problem)).toMatch(
      /^the result was still handed over \d+ s after it was collected$/,
    );
    expect(run.notes.some((note) => /^waiting \d+ s for the result to be erased$/.test(note))).toBe(true);
  });

  it("raises the alarm when a ticket with another key is answered", async () => {
    // A server with the fault: whatever ticket a zero-wait get_review presents, it is given the real one's result.
    let real = "";
    const faulty = (http: Http): Http => {
      return (path, init) => {
        const body = JSON.parse(typeof init.body === "string" ? init.body : "{}") as {
          params?: { name?: string; arguments?: { ticket?: string; wait_s?: number } };
        };
        const args = body.params?.arguments;
        if (body.params?.name === "get_review" && args !== undefined) {
          if (args.wait_s === undefined) {
            real = args.ticket ?? "";
          } else {
            args.ticket = real;
          }
        }
        return http(path, { ...init, body: JSON.stringify(body) });
      };
    };
    const run = runFor(world, { http: faulty });
    const { tokens } = await signInAsTheCheck(world);
    await checkSignedIn(run.deps, tokens.accessToken);
    const wrongKey = run.results.find(
      (result) => result.check === "a ticket with the wrong key gets nothing",
    );
    expect(wrongKey).toMatchObject({
      ok: false,
      problem: "A TICKET WITH THE WRONG KEY WAS ANSWERED. Treat this as a security fault",
    });
  });

  it("names what an older deploy lacks, and runs no job against it", async () => {
    const reply = (id: number, result: unknown) => Response.json({ jsonrpc: "2.0", id, result });
    const old: Http = async (_path, init) => {
      const body = JSON.parse(String(init.body)) as { id: number; method: string; params: { name?: string } };
      if (body.method === "tools/list") {
        return reply(body.id, {
          tools: ["independent_view", "challenge", "chairman", "full_review", "record_outcome", "stats"].map(
            (name) => ({ name, inputSchema: { type: "object", properties: {} } }),
          ),
        });
      }
      if (body.params.name === "stats") {
        return reply(body.id, { content: [{ type: "text", text: JSON.stringify({ total_calls: 3 }) }] });
      }
      return reply(body.id, {
        isError: true,
        content: [{ type: "text", text: JSON.stringify({ error: "invalid_input", message: MARK }) }],
      });
    };
    const run = runFor(world, { http: () => old });
    await checkSignedIn(run.deps, "invented-token");
    expect(run.results.map((result) => [result.check, result.problem])).toEqual([
      [CHECKS[0], "the tool list lacks get_review: is this deploy the newest code?"],
      [CHECKS[1], "the server started no job (invalid_input)"],
      [CHECKS[2], "not run: no job was started"],
      [CHECKS[3], "not run: no job was started"],
      [CHECKS[4], "not run: no job was started"],
      [CHECKS[5], "not run: no job was started"],
      [CHECKS[6], "not run: no job was started"],
    ]);
    expect(JSON.stringify(run.results)).not.toContain(MARK);
  });

  it("reports a server that cannot be reached without the error's own text", async () => {
    const down: Http = () =>
      Promise.reject(new TypeError(`${MARK} fetch failed`, { cause: { code: "ECONNREFUSED" } }));
    const run = runFor(world, { http: () => down });
    expect(await checkHealth(run.deps)).toEqual({ ok: false, commit: undefined });
    expect(run.results[0]?.problem).toBe("the request did not get through (ECONNREFUSED)");
  });

  it("waits for a result exactly as long as the server keeps one", () => {
    expect(ERASE_AFTER_MS).toBe(COLLECTED_GRACE_MS);
  });
});

describe("the live check's own pieces", () => {
  it("finds the reply to its request in a stream of events or a plain body", () => {
    const stream = `event: message\r\ndata: {"jsonrpc":"2.0","id":2,"result":{"a":1}}\r\n\r\n: keep-alive\n\ndata: {"jsonrpc":"2.0","id":3,"result":{"a":2}}\n\n`;
    expect(readMessage("text/event-stream; charset=utf-8", stream, 3)).toMatchObject({ result: { a: 2 } });
    expect(readMessage("text/event-stream", stream, 4)).toBeUndefined();
    expect(readMessage("application/json", '{"jsonrpc":"2.0","id":1,"result":{}}', 1)).toMatchObject({
      id: 1,
    });
    expect(readMessage("application/json", "not json", 1)).toBeUndefined();
  });

  it("describes a result by a fixed list of short fields, and nothing else", () => {
    const described = describeResult({
      model: "google/gemini-4-neon",
      provider_served: "Google",
      retention: "safety",
      effort: "low",
      attempts: 1,
      latency_ms: 4200,
      empty_answer: false,
      parse_failed: false,
      usage: { prompt_tokens: 50, completion_tokens: 120, cost: 0.01, note: MARK },
      response: { answer: ANSWER },
      raw_text: ANSWER,
      lens: MARK,
      model_version_served: `${MARK} `.repeat(30),
    });
    expect(described).toEqual({
      model: "google/gemini-4-neon",
      provider_served: "Google",
      retention: "safety",
      effort: "low",
      attempts: 1,
      latency_ms: 4200,
      empty_answer: false,
      parse_failed: false,
      usage: { prompt_tokens: 50, completion_tokens: 120, cost: 0.01 },
    });
  });

  it("forges a ticket for the same job with another key", () => {
    const ticket = `ov1_00000000-0000-4000-8000-000000000001_${"A".repeat(43)}`;
    const forged = withAnotherKey(ticket);
    expect(forged).not.toBe(ticket);
    expect(forged.slice(0, 41)).toBe(ticket.slice(0, 41));
    expect(parseTicket(forged)?.callId).toBe("00000000-0000-4000-8000-000000000001");
    expect(() => withAnotherKey("not a ticket")).toThrow("not a ticket");
  });

  it.each([
    ["https://worker.example", "https://worker.example"],
    ["  https://worker.example/mcp?x=1  ", "https://worker.example"],
    ["http://localhost:8787/", "http://localhost:8787"],
    ["http://127.0.0.1:8787", "http://127.0.0.1:8787"],
  ])("takes %j as the server %s", (text, origin) => {
    expect(serverOrigin(text)).toBe(origin);
  });

  it.each([
    "http://worker.example",
    "https://user:secret@worker.example",
    "ftp://worker.example",
    "worker.example",
    "",
  ])("refuses to sign in to %j", (text) => {
    expect(() => serverOrigin(text)).toThrow(ServerAddressError);
  });

  it("puts the challenge in the address to open, never the verifier", async () => {
    const request: SignIn = {
      origin: ORIGIN,
      clientId: "invented-client-0001",
      redirectUri: REDIRECT,
      state: "invented-state",
      verifier: "invented-verifier-".padEnd(64, "v"),
    };
    const url = new URL(await authorizeUrl(request));
    expect(url.origin + url.pathname).toBe(`${ORIGIN}/authorize`);
    expect(url.searchParams.get("code_challenge")).toBe(await s256(request.verifier));
    expect(await challengeFor(request.verifier)).toBe(await s256(request.verifier));
    expect(url.searchParams.get("resource")).toBe(`${ORIGIN}/mcp`);
    expect(url.href).not.toContain(request.verifier);
    expect(tokenRequest(request, "invented-code").get("code_verifier")).toBe(request.verifier);
  });

  it("takes only the answer to its own sign-in from the listening port", () => {
    const state = "invented-state";
    expect(readCallback(`/callback?code=abc&state=${state}`, state)).toEqual({ kind: "code", code: "abc" });
    expect(readCallback(`/callback?error=access_denied&state=${state}`, state)).toEqual({
      kind: "refused",
      error: "access_denied",
    });
    expect(
      readCallback(`/callback?error=${encodeURIComponent(`${MARK} <b>`)}&state=${state}`, state),
    ).toEqual({
      kind: "refused",
      error: "unknown_error",
    });
    for (const stray of [
      "/callback?code=abc&state=another-state",
      "/callback?code=abc",
      `/elsewhere?code=abc&state=${state}`,
      `/callback?state=${state}`,
      "/favicon.ico",
    ]) {
      expect(readCallback(stray, state)).toEqual({ kind: "other" });
    }
  });

  it("ends a sign-in by its refresh token when it has one, and by its access token when not", () => {
    expect(
      Object.fromEntries(revocationRequest("client-1", { accessToken: "a", refreshToken: "r" })),
    ).toEqual({ token: "r", token_type_hint: "refresh_token", client_id: "client-1" });
    expect(
      Object.fromEntries(revocationRequest("client-1", { accessToken: "a", refreshToken: undefined })),
    ).toEqual({ token: "a", token_type_hint: "access_token", client_id: "client-1" });
    expect(readTokens({ access_token: "a" })).toEqual({ accessToken: "a", refreshToken: undefined });
    expect(readTokens({ refresh_token: "r" })).toBeNull();
    expect(readTokens("a")).toBeNull();
  });
});
