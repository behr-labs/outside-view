// The live check (scripts/live.ts), run here against the Worker's own code:
// the same checks, with the network, the clock, the model provider and
// Cloudflare Access replaced. Everything is invented.

import { abortAllDurableObjects, listDurableObjectIds, runDurableObjectAlarm } from "cloudflare:test";
import { env } from "cloudflare:workers";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import {
  type CheckResult,
  checkSignedIn,
  checkSignInEnds,
  checkStrangers,
  describeResult,
  ERASE_AFTER_MS,
  type Http,
  type LiveDeps,
  type OwnSignIn,
  QUESTION,
  readMessage,
  withAnotherKey,
} from "../scripts/lib/live-checks.ts";
import {
  authorizeUrl,
  challengeFor,
  newVerifier,
  readCallback,
  readClientId,
  readEndpoints,
  readTokens,
  registrationRequest,
  revocationRequests,
  ServerAddressError,
  type SignIn,
  serverOrigin,
  signInPages,
  tokenRequest,
} from "../scripts/lib/live-oauth.ts";
import { COLLECTED_GRACE_MS, jobRuntime } from "../src/jobs/job.ts";
import { parseTicket } from "../src/jobs/seal.ts";
import { call, makeWorld, migrate, ORIGIN, signedIn, type World } from "./helpers.ts";

const MARK = "INVENTED";
const ANSWER =
  `${MARK}-ANSWER two smaller ovens. If one fails the bakery keeps trading, and different ` +
  "products can bake at different temperatures at the same time.";
const TOKEN = "invented-access-token";
const REFRESH = "invented-refresh-token";
const RENEWED = "invented-renewed-token";
const RENEWED_REFRESH = "invented-renewed-refresh-token";
const UNKNOWN_TOKEN = {
  status: 400,
  body: { error: "invalid_grant", error_description: "Invalid access token" },
};
const REDIRECT = "http://127.0.0.1:49152/callback";
const CHECKS = [
  "the tool list has get_review and `background`",
  "stats says which version is running",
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
  /** The sign-in at an Access that answers 400 for a token it does not know, as the real one does. */
  readonly signIn: OwnSignIn;
}

/** The check's surroundings: requests go to the Worker's code, and a long sleep lets erasures fall due. */
function runFor(
  world: World,
  options: {
    erase?: boolean;
    http?: (real: Http) => Http;
    /** The tokens Access really ends when asked to. By default the first one ends the whole sign-in. */
    ends?: "all" | "access only" | "none";
  } = {},
): Run {
  const results: CheckResult[] = [];
  const notes: string[] = [];
  const sent: string[] = [];
  let skipped = 0;
  const ends = options.ends ?? "all";
  /** The tokens that work: access tokens open the server, refresh tokens renew the sign-in. */
  const working = new Set([TOKEN, REFRESH]);
  // Access's part: no valid token, and none of the Worker's code runs.
  const real: Http = async (path, init) => {
    sent.push(typeof init.body === "string" ? init.body : "");
    const token = new Headers(init.headers).get("authorization")?.replace(/^Bearer /, "") ?? "";
    return working.has(token) && !token.includes("refresh")
      ? call(world, path, init, signedIn())
      : new Response(null, { status: 401 });
  };
  return {
    results,
    notes,
    sent,
    signIn: {
      origin: ORIGIN,
      clientId: "client-1",
      tokens: { accessToken: TOKEN, refreshToken: REFRESH },
      revoke: async (form) => {
        const token = form.get("token") ?? "";
        const refresh = token.includes("refresh");
        if (!working.has(token) || ends === "none" || (refresh && ends === "access only")) {
          return UNKNOWN_TOKEN;
        }
        if (refresh) {
          working.clear();
        } else {
          working.delete(token);
        }
        return { status: 200, body: undefined };
      },
      token: async (form) => {
        const token = form.get("refresh_token") ?? "";
        if (form.get("grant_type") !== "refresh_token" || !working.has(token)) {
          return UNKNOWN_TOKEN;
        }
        working.delete(token);
        working.add(RENEWED).add(RENEWED_REFRESH);
        return { status: 200, body: { access_token: RENEWED, refresh_token: RENEWED_REFRESH } };
      },
    },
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

describe("the live check, against the Worker's own code", () => {
  const realFetch = jobRuntime.fetch;
  let world: World;

  beforeEach(async () => {
    await migrate(env.DB);
    world = makeWorld();
    world.modelReply = modelAnswers;
    jobRuntime.fetch = world.fetch;
  });

  afterEach(async () => {
    jobRuntime.fetch = realFetch;
    await abortAllDurableObjects();
  });

  it("passes every check on a healthy server, and reports no content, ticket or token", async () => {
    const run = runFor(world);
    world.env.COMMIT = "abcdef0123456789";
    expect(await checkStrangers(run.deps)).toBe(true);
    expect(await checkSignedIn(run.deps, TOKEN)).toBe("abcdef0123456789");
    expect(run.results.filter((result) => !result.ok)).toEqual([]);
    expect(run.results.map((result) => result.check)).toEqual([
      "a stranger is turned away before the server's code runs",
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

    expect(await checkSignInEnds(run.deps, run.signIn)).toBe(true);

    const reported = JSON.stringify([run.results, run.notes]);
    expect(reported).not.toContain(MARK);
    expect(reported).not.toContain("ov1_");
    expect(reported).not.toContain(TOKEN);
    expect(reported).not.toContain("bakery");
  });

  it("goes by whether the sign-in still works, not by what Access answers when asked to end it", async () => {
    const run = runFor(world);
    expect(await checkSignInEnds(run.deps, run.signIn)).toBe(true);
    // The first request ended the whole sign-in, so the others name tokens Access no longer knows.
    expect(run.notes).toEqual([
      "asked Access to end the refresh_token: answered HTTP 200",
      "asked Access to end the access_token: answered HTTP 400 (invalid_grant)",
      "asked Access to end the refresh_token: answered HTTP 400 (invalid_grant)",
      "asked Access to end the access_token: answered HTTP 400 (invalid_grant)",
    ]);
    expect(run.results).toMatchObject([{ check: "the check's own sign-in is ended", ok: true }]);
  });

  const RENEWABLE =
    "its refresh token still gave a new access token after it was ended: revoke your session in Zero Trust";

  it("says so when the sign-in can still be renewed, and ends what it was given", async () => {
    const run = runFor(world, { ends: "access only" });
    expect(await checkSignInEnds(run.deps, run.signIn)).toBe(false);
    expect(run.results[0]?.problem).toBe(RENEWABLE);
    expect(run.notes).toHaveLength(6);
    expect(JSON.stringify([run.results, run.notes])).not.toContain("invented-");
  });

  it("says so when nothing was ended", async () => {
    const run = runFor(world, { ends: "none" });
    expect(await checkSignInEnds(run.deps, run.signIn)).toBe(false);
    expect(run.results[0]?.problem).toBe(
      `a minute after it was ended, its access token was answered HTTP 200, not HTTP 401; ${RENEWABLE}`,
    );
  });

  it("does not take a refusal as proof when the sign-in could not be renewed to begin with", async () => {
    const run = runFor(world);
    expect(await checkSignInEnds(run.deps, { ...run.signIn, token: async () => UNKNOWN_TOKEN })).toBe(false);
    expect(run.results[0]?.problem).toBe(
      "it could not be renewed before it was ended (HTTP 400 (invalid_grant)), so the end is not proven",
    );
    // It was still ended.
    expect(run.notes[0]).toBe("asked Access to end the refresh_token: answered HTTP 200");
  });

  it.each([
    ["Access did not answer whether it can still be renewed", undefined],
    ["asked to renew it, Access answered HTTP 503, not invalid_grant", { status: 503, body: undefined }],
  ])("does not pass when it cannot tell: %s", async (problem, later) => {
    const run = runFor(world);
    let calls = 0;
    const token: OwnSignIn["token"] = async (form) => {
      calls += 1;
      if (calls === 1) {
        return run.signIn.token(form);
      }
      return later ?? Promise.reject(new Error("invented"));
    };
    expect(await checkSignInEnds(run.deps, { ...run.signIn, token })).toBe(false);
    expect(run.results[0]?.problem).toBe(problem);
  });

  it("does not pass when the requests that end it never arrive", async () => {
    const run = runFor(world);
    const revoke = () => Promise.reject(new Error("invented"));
    expect(await checkSignInEnds(run.deps, { ...run.signIn, revoke })).toBe(false);
    expect(run.notes[0]).toBe("asked Access to end the refresh_token: answered nothing");
  });

  it("fails the collection when the model gives nothing, and still checks the wrong key and the log", async () => {
    world.modelReply = () => Response.json({ error: { code: 500 } }, { status: 500 });
    const run = runFor(world);
    await checkSignedIn(run.deps, TOKEN);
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
    await checkSignedIn(run.deps, TOKEN);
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
    await checkSignedIn(run.deps, TOKEN);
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
      [CHECKS[1], "stats does not say which version is running: is this deploy the newest code?"],
      [CHECKS[2], "the server started no job (invalid_input)"],
      [CHECKS[3], "not run: no job was started"],
      [CHECKS[4], "not run: no job was started"],
      [CHECKS[5], "not run: no job was started"],
      [CHECKS[6], "not run: no job was started"],
      [CHECKS[7], "not run: no job was started"],
    ]);
    expect(JSON.stringify(run.results)).not.toContain(MARK);
  });

  it.each([
    ["the server's own refusal", () => call(makeWorld(), "/mcp")],
    ["a page", async () => new Response("hello")],
    [
      "a redirect to anywhere but Access",
      async () =>
        new Response(null, { status: 302, headers: { location: "https://cloudflareaccess.com.example/" } }),
    ],
  ])("fails when a stranger is answered with %s", async (_label, answer) => {
    const run = runFor(world, { http: () => answer });
    expect(await checkStrangers(run.deps)).toBe(false);
    expect(String(run.results[0]?.problem)).toContain("is Cloudflare Access in front of the whole Worker");
  });

  it("takes Access's own sign-in page as a refusal, but not one address left open", async () => {
    const page: Http = async () =>
      new Response(null, { status: 302, headers: { location: "https://team.cloudflareaccess.com/login" } });
    expect(await checkStrangers(runFor(world, { http: () => page }).deps)).toBe(true);
    const open: Http = (path, init) =>
      path === "/health" ? Promise.resolve(new Response("{}")) : page(path, init);
    const run = runFor(world, { http: () => open });
    expect(await checkStrangers(run.deps)).toBe(false);
    expect(String(run.results[0]?.problem)).toContain("GET /health");
  });

  it("reports a server that cannot be reached without the error's own text", async () => {
    const down: Http = () =>
      Promise.reject(new TypeError(`${MARK} fetch failed`, { cause: { code: "ECONNREFUSED" } }));
    const run = runFor(world, { http: () => down });
    expect(await checkStrangers(run.deps)).toBe(false);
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
  ])("takes %j as the server %s", (text, origin) => {
    expect(serverOrigin(text)).toBe(origin);
  });

  it.each([
    "http://worker.example",
    "http://localhost:8787",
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
      authorize: "https://team.cloudflareaccess.com/authorization",
      clientId: "invented-client-0001",
      redirectUri: REDIRECT,
      state: "invented-state",
      verifier: "invented-verifier-".padEnd(64, "v"),
    };
    const url = new URL(await authorizeUrl(request));
    expect(url.origin + url.pathname).toBe("https://team.cloudflareaccess.com/authorization");
    expect(url.searchParams.get("code_challenge")).toBe(await challengeFor(request.verifier));
    // The worked example of RFC 7636, appendix B.
    expect(await challengeFor("dBjftJeZ4CVP-mB92K27uhbUJU1p1r_wW1gFWFOEjXk")).toBe(
      "E9Melhoa2OwvFrEMTJguCHaoeK1t8URWbuGJSstw-cM",
    );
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

  it("sends the browser on to the sign-in page once", () => {
    let address: string | undefined;
    const page = signInPages("/start/invented", "invented-state", () => address);
    expect(page("GET", "/start/invented").status).toBe(410);
    address = "https://team.cloudflareaccess.com/authorization?state=invented-state";
    expect(page("POST", "/start/invented").status).toBe(404);
    expect(page("GET", "/start/another").status).toBe(404);
    expect(page("GET", "/start/invented")).toMatchObject({ status: 302, location: address });
    const again = page("GET", "/start/invented");
    expect(again.status).toBe(410);
    expect(JSON.stringify(again)).not.toContain("invented-state");
  });

  it("goes on waiting after a refusal, and takes the code that follows", () => {
    const page = signInPages("/start/invented", "invented-state", () => undefined);
    const refused = page("GET", "/callback?error=access_denied&state=invented-state");
    expect(refused).toMatchObject({ status: 200, refused: "access_denied" });
    expect(refused).not.toHaveProperty("code");
    expect(page("GET", "/callback?error=access_denied&state=other")).toEqual({
      status: 404,
      text: "Nothing here.",
    });
    expect(page("GET", "/callback?code=abc&state=invented-state")).toMatchObject({
      status: 200,
      code: "abc",
    });
  });

  it("ends a sign-in by its refresh token first, then its access token", () => {
    const forms = (refreshToken: string | undefined) =>
      revocationRequests("client-1", { accessToken: "a", refreshToken }).map((form) =>
        Object.fromEntries(form),
      );
    const access = { token: "a", token_type_hint: "access_token", client_id: "client-1" };
    expect(forms("r")).toEqual([
      { token: "r", token_type_hint: "refresh_token", client_id: "client-1" },
      access,
    ]);
    expect(forms(undefined)).toEqual([access]);
    expect(readTokens({ access_token: "a" })).toEqual({ accessToken: "a", refreshToken: undefined });
    expect(readTokens({ refresh_token: "r" })).toBeNull();
    expect(readTokens("a")).toBeNull();
  });

  const team = "https://team.cloudflareaccess.com/oauth";
  const published = {
    issuer: "https://team.cloudflareaccess.com",
    authorization_endpoint: `${team}/authorization`,
    token_endpoint: `${team}/token`,
    registration_endpoint: `${team}/registration`,
    revocation_endpoint: `${ORIGIN}/revoke`,
  };

  it("finds Access's addresses in what the server publishes", () => {
    expect(readEndpoints(published, ORIGIN)).toEqual({
      authorize: `${team}/authorization`,
      token: `${team}/token`,
      register: `${team}/registration`,
      revoke: `${ORIGIN}/revoke`,
    });
  });

  it.each([
    "http://team.cloudflareaccess.com/token",
    "https://cloudflareaccess.com.example/token",
    "https://evilcloudflareaccess.com/token",
    "https://other.example/token",
    "https://user:secret@team.cloudflareaccess.com/token",
    "https://team.cloudflareaccess.com:8443/token",
    "not a url",
    7,
    undefined,
  ])("sends no sign-in to %j", (address) => {
    expect(readEndpoints({ ...published, token_endpoint: address }, ORIGIN)).toBeNull();
    expect(readEndpoints({ ...published, authorization_endpoint: address }, ORIGIN)).toBeNull();
  });

  it("registers as a public client with this computer's port alone, and reads the ID it is given", () => {
    expect(registrationRequest(REDIRECT)).toMatchObject({
      redirect_uris: [REDIRECT],
      token_endpoint_auth_method: "none",
    });
    expect(readClientId({ client_id: "abc.def" })).toBe("abc.def");
    for (const bad of [null, "abc", {}, { client_id: "" }, { client_id: 7 }, { client_id: "a b" }]) {
      expect(readClientId(bad)).toBeNull();
    }
  });

  it("makes a verifier whose challenge starts with a letter or a digit", async () => {
    // Challenges of invented verifiers: the loop has to pass over the ones that start with "-" or "_".
    let made = 0;
    const seen: string[] = [];
    for (let n = 0; n < 200; n += 1) {
      const verifier = await newVerifier(() => `invented-${made++}`);
      seen.push((await challengeFor(verifier)).slice(0, 1));
    }
    expect(seen.every((first) => /[A-Za-z0-9]/.test(first))).toBe(true);
    expect(made).toBeGreaterThan(200);
  });
});
