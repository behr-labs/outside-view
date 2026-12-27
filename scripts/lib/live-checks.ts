// What scripts/live.ts checks on a deployed server, as functions of the
// requests they make. Everything that touches the outside world (the network,
// the clock, the terminal) is passed in, so the same checks run in the tests
// against the Worker's own code.
//
// The checks make one background call end to end: start, collect, collect
// once more, a ticket with the wrong key, and the erasure a minute after the
// result was collected. What they report is metadata only. The answer the
// model gave is looked at for one thing, whether there is one, and is never
// printed, returned or stored. The ticket is a secret and stays in here.

import { randomToken, readTokens, renewalRequest, revocationRequests, type Tokens } from "./live-oauth.ts";

/** Sends one request to the server. `path` starts with a slash. */
export type Http = (path: string, init: RequestInit) => Promise<Response>;

export interface LiveDeps {
  readonly http: Http;
  readonly sleep: (ms: number) => Promise<void>;
  readonly now: () => number;
  /** Called once per check, as it ends. */
  readonly report: (result: CheckResult) => void;
  /** A line about a wait in progress. */
  readonly note: (text: string) => void;
}

/** How one check ended. `problem` is fixed text and codes, never content. */
export interface CheckResult {
  readonly check: string;
  readonly ok: boolean;
  readonly [detail: string]: unknown;
}

/** Every tool a current server lists. */
export const TOOLS = [
  "independent_view",
  "challenge",
  "chairman",
  "full_review",
  "get_review",
  "record_outcome",
  "stats",
] as const;
/** The tools that can run in the background. */
export const MODEL_TOOLS = ["independent_view", "challenge", "chairman", "full_review"] as const;

/**
 * Fixed, invented test material. Nothing here is anyone's real question. It asks for a full
 * answer on purpose: the server reads an answer of a few words as no answer at all.
 */
export const QUESTION =
  "A small bakery is choosing between buying one large oven or two smaller ones. " +
  "What are the main trade-offs, and which would you choose?";

/** How long the server keeps a result after it was collected. A test holds this to the server's own value. */
export const ERASE_AFTER_MS = 60_000;
/** Alarms can fire a little late, so the erasure is looked for this long after it was due. */
const ERASE_MARGIN_MS = 10_000;
const ERASE_RETRY_MS = 15_000;
const ERASE_TRIES = 4;
/** How long past its budget a job is waited for before the check gives up. */
const BUDGET_MARGIN_MS = 60_000;
/** The least time between two get_review calls, whatever the server answers. */
const POLL_PAUSE_MS = 1_000;
/** How often a call that did not get through, or that the server says to repeat, is made again. */
const SOFT_RETRIES = 3;
/** A sign-in that was ended can take a while to be refused everywhere. */
const SETTLE_TRIES = 7;
const SETTLE_PAUSE_MS = 10_000;

const TICKET = /^(ov1_[0-9a-f-]{36}_)[A-Za-z0-9_-]{43}$/;
const CODE = /^[a-z_]{1,40}$/;

/** A check that failed, with what to tell the deployer. Fixed text only. */
export class Failed extends Error {
  override readonly name = "Failed";
}

function problemOf(error: unknown): string {
  if (error instanceof Failed) {
    return error.message;
  }
  // A short runtime code such as ECONNRESET, for connection failures. Never an error's own text.
  const cause = error instanceof Error ? (error.cause as { code?: unknown } | undefined) : undefined;
  const code =
    typeof cause?.code === "string" && /^[A-Z0-9_]{1,40}$/.test(cause.code) ? ` (${cause.code})` : "";
  const timedOut = error instanceof Error && (error.name === "TimeoutError" || error.name === "AbortError");
  return timedOut ? "the server did not answer in time" : `the request did not get through${code}`;
}

async function attempt(
  deps: LiveDeps,
  check: string,
  work: () => Promise<Record<string, unknown>>,
): Promise<boolean> {
  let result: CheckResult;
  try {
    result = { check, ok: true, ...(await work()) };
  } catch (error) {
    result = { check, ok: false, problem: problemOf(error) };
  }
  deps.report(result);
  return result.ok;
}

function notRun(deps: LiveDeps, check: string, because: string): void {
  deps.report({ check, ok: false, problem: `not run: ${because}` });
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

/** The JSON-RPC reply to request `id` in a response body: one JSON object, or a stream of events. */
export function readMessage(
  contentType: string,
  text: string,
  id: number,
): Record<string, unknown> | undefined {
  const candidates: string[] = [];
  if (contentType.includes("text/event-stream")) {
    for (const line of text.split(/\r?\n/)) {
      if (line.startsWith("data:")) {
        candidates.push(line.slice(5));
      }
    }
  } else {
    candidates.push(text);
  }
  for (const candidate of candidates) {
    let parsed: unknown;
    try {
      parsed = JSON.parse(candidate);
    } catch {
      continue;
    }
    if (isRecord(parsed) && parsed.id === id) {
      return parsed;
    }
  }
  return undefined;
}

interface Session {
  readonly deps: LiveDeps;
  readonly token: string | undefined;
  requests: number;
}

async function rpc(session: Session, method: string, params: Record<string, unknown>): Promise<unknown> {
  session.requests += 1;
  const id = session.requests;
  const headers: Record<string, string> = {
    "content-type": "application/json",
    accept: "application/json, text/event-stream",
  };
  if (session.token !== undefined) {
    headers.authorization = `Bearer ${session.token}`;
  }
  const response = await session.deps.http("/mcp", {
    method: "POST",
    headers,
    body: JSON.stringify({ jsonrpc: "2.0", id, method, params }),
  });
  const text = await response.text();
  if (response.status === 401 || response.status === 403) {
    throw new Failed(`the server refused the sign-in it had just given (HTTP ${response.status})`);
  }
  if (response.status !== 200) {
    throw new Failed(`the server answered HTTP ${response.status}`);
  }
  const message = readMessage(response.headers.get("content-type") ?? "", text, id);
  if (message === undefined) {
    throw new Failed("the server's reply held no answer to the request");
  }
  if (message.error !== undefined) {
    const code =
      isRecord(message.error) && typeof message.error.code === "number" ? ` ${message.error.code}` : "";
    throw new Failed(`the server answered with protocol error${code}`);
  }
  return message.result;
}

/** A tool's reply: what it returned, or the error it reported. */
interface ToolReply {
  readonly isError: boolean;
  readonly payload: Record<string, unknown>;
}

async function callTool(session: Session, name: string, args: Record<string, unknown>): Promise<ToolReply> {
  const result = await rpc(session, "tools/call", { name, arguments: args });
  if (!isRecord(result)) {
    throw new Failed(`${name} did not return a tool result`);
  }
  let payload: unknown = result.structuredContent;
  if (!isRecord(payload)) {
    const first = Array.isArray(result.content) ? (result.content[0] as unknown) : undefined;
    try {
      payload = JSON.parse(isRecord(first) && typeof first.text === "string" ? first.text : "");
    } catch {
      payload = undefined;
    }
  }
  if (!isRecord(payload)) {
    throw new Failed(`${name} returned a result that could not be read`);
  }
  return { isError: result.isError === true, payload };
}

/** The error code of a failed tool call. Only a code in the server's own form is passed on. */
function codeOf(reply: ToolReply): string {
  const code = reply.payload.error;
  return typeof code === "string" && CODE.test(code) ? code : "unknown_error";
}

const TEXT_FIELDS = [
  "model",
  "model_version_served",
  "provider_served",
  "retention",
  "endpoint",
  "effort",
  "structured_output",
] as const;
const OTHER_FIELDS = ["attempts", "latency_ms", "parse_failed", "empty_answer"] as const;

/** The metadata of a result: a fixed list of fields, short values only, so no content can ride along. */
export function describeResult(result: Record<string, unknown>): Record<string, unknown> {
  const described: Record<string, unknown> = {};
  for (const field of TEXT_FIELDS) {
    const value = result[field];
    if (typeof value === "string" && value.length <= 100) {
      described[field] = value;
    }
  }
  for (const field of OTHER_FIELDS) {
    const value = result[field];
    if (typeof value === "number" || typeof value === "boolean") {
      described[field] = value;
    }
  }
  if (isRecord(result.usage)) {
    const usage: Record<string, number> = {};
    for (const [name, value] of Object.entries(result.usage)) {
      if (typeof value === "number" && CODE.test(name)) {
        usage[name] = value;
      }
    }
    described.usage = usage;
  }
  return described;
}

/** A ticket for the same job with another key: what a caller who had seen only the job's ID could forge. */
export function withAnotherKey(ticket: string): string {
  const prefix = TICKET.exec(ticket)?.[1];
  if (prefix === undefined) {
    throw new Failed("the server returned something that is not a ticket");
  }
  let forged = ticket;
  while (forged === ticket) {
    forged = prefix + randomToken(32);
  }
  return forged;
}

/** The addresses a stranger might try: the tools, one nobody serves, and the public check earlier versions had. */
export const CLOSED = ["/mcp", "/", "/health"] as const;

/** True if a reply is Cloudflare Access turning a stranger away: a 401, or its own sign-in page. */
function turnedAwayByAccess(response: Response): boolean {
  if (response.status === 401) {
    return true;
  }
  if (response.status < 300 || response.status > 399) {
    return false;
  }
  try {
    const target = new URL(response.headers.get("location") ?? "");
    return target.protocol === "https:" && target.hostname.endsWith(".cloudflareaccess.com");
  } catch {
    return false;
  }
}

/**
 * Nobody gets an answer from this server's own code without a sign-in. The
 * code refuses a stranger too (HTTP 403), but a reply of its own means that
 * Access is not in front of it, so that is a failure here.
 */
export function checkStrangers(deps: LiveDeps): Promise<boolean> {
  return attempt(deps, "a stranger is turned away before the server's code runs", async () => {
    for (const path of CLOSED) {
      for (const method of path === "/mcp" ? ["POST", "GET"] : ["GET"]) {
        const response = await deps.http(path, {
          method,
          redirect: "manual",
          ...(method === "POST"
            ? {
                headers: {
                  "content-type": "application/json",
                  accept: "application/json, text/event-stream",
                },
                body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/list", params: {} }),
              }
            : {}),
        });
        await response.body?.cancel();
        if (!turnedAwayByAccess(response)) {
          throw new Failed(
            `${method} ${path} with no sign-in was answered HTTP ${response.status}: ` +
              "is Cloudflare Access in front of the whole Worker, and is this its address?",
          );
        }
      }
    }
    return {};
  });
}

/** What Cloudflare Access answered: the status, and the reply if it was JSON. */
export interface AccessReply {
  readonly status: number;
  readonly body: unknown;
}

/** The check's own sign-in, with the two addresses at Access that end it and renew it. */
export interface OwnSignIn {
  readonly origin: string;
  readonly clientId: string;
  readonly tokens: Tokens;
  readonly revoke: (form: URLSearchParams) => Promise<AccessReply>;
  readonly token: (form: URLSearchParams) => Promise<AccessReply>;
}

/** An answer of Access as a status and an OAuth error code. Never its free text. */
function describeReply({ status, body }: AccessReply): string {
  const error = typeof body === "object" && body !== null && "error" in body ? body.error : undefined;
  return `HTTP ${status}${typeof error === "string" && CODE.test(error) ? ` (${error})` : ""}`;
}

/** Asks Access to end a sign-in. What it answered is noted, and proves nothing either way. */
async function endSignIn(deps: LiveDeps, signIn: OwnSignIn, tokens: Tokens): Promise<void> {
  for (const form of revocationRequests(signIn.clientId, tokens)) {
    let answer: string;
    try {
      answer = describeReply(await signIn.revoke(form));
    } catch {
      answer = "nothing";
    }
    deps.note(`asked Access to end the ${form.get("token_type_hint")}: answered ${answer}`);
  }
}

/** Whether the server turns the access token away, looked at for up to a minute. */
async function accessTokenProblem(deps: LiveDeps, token: string): Promise<string | undefined> {
  let last = "";
  for (let tries = 1; tries <= SETTLE_TRIES; tries += 1) {
    if (tries > 1) {
      await deps.sleep(SETTLE_PAUSE_MS);
    }
    try {
      const response = await deps.http("/mcp", {
        method: "POST",
        headers: {
          "content-type": "application/json",
          accept: "application/json, text/event-stream",
          authorization: `Bearer ${token}`,
        },
        body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/list", params: {} }),
      });
      await response.body?.cancel();
      if (response.status === 401) {
        return undefined;
      }
      last = `HTTP ${response.status}`;
    } catch {
      last = "nothing";
    }
  }
  return `a minute after it was ended, its access token was answered ${last}, not HTTP 401`;
}

/** Asks Access for new tokens with the refresh token. */
async function renew(signIn: OwnSignIn, refreshToken: string): Promise<AccessReply | undefined> {
  try {
    return await signIn.token(renewalRequest(signIn.clientId, refreshToken, signIn.origin));
  } catch {
    return undefined;
  }
}

/** Whether Access refuses to renew the sign-in. If it does renew it, what it gave is ended too. */
async function renewalProblem(
  deps: LiveDeps,
  signIn: OwnSignIn,
  refreshToken: string,
): Promise<string | undefined> {
  const reply = await renew(signIn, refreshToken);
  if (reply === undefined) {
    return "Access did not answer whether it can still be renewed";
  }
  const renewed = readTokens(reply.body);
  if (renewed !== null) {
    await endSignIn(deps, signIn, renewed);
    return "its refresh token still gave a new access token after it was ended: revoke your session in Zero Trust";
  }
  const { body } = reply;
  return typeof body === "object" && body !== null && "error" in body && body.error === "invalid_grant"
    ? undefined
    : `asked to renew it, Access answered ${describeReply(reply)}, not invalid_grant`;
}

/**
 * Ends the check's own sign-in and proves it by use: the access tokens open
 * nothing and the refresh tokens give no new one. The sign-in is renewed once
 * first, so that a refusal afterwards means it has ended and not that the
 * request was never right. Access's answers to the requests that end it decide
 * nothing: it answers 400 for a token it does not know, where RFC 7009 has
 * 200, so a token that ended with the one before it looks like a refusal.
 */
export function checkSignInEnds(deps: LiveDeps, signIn: OwnSignIn): Promise<boolean> {
  return attempt(deps, "the check's own sign-in is ended", async () => {
    const problems: (string | undefined)[] = [];
    const held = [signIn.tokens];
    if (signIn.tokens.refreshToken !== undefined) {
      const reply = await renew(signIn, signIn.tokens.refreshToken);
      const renewed = reply === undefined ? null : readTokens(reply.body);
      if (renewed === null) {
        const answer = reply === undefined ? "nothing" : describeReply(reply);
        problems.push(`it could not be renewed before it was ended (${answer}), so the end is not proven`);
      } else {
        held.unshift(renewed);
      }
    }
    for (const tokens of held) {
      await endSignIn(deps, signIn, tokens);
    }
    for (const { accessToken } of held) {
      problems.push(await accessTokenProblem(deps, accessToken));
    }
    const refreshTokens = new Set(held.map(({ refreshToken }) => refreshToken));
    for (const refreshToken of refreshTokens) {
      if (refreshToken !== undefined) {
        problems.push(await renewalProblem(deps, signIn, refreshToken));
      }
    }
    const found = new Set(problems.filter((problem) => problem !== undefined));
    if (found.size > 0) {
      throw new Failed([...found].join("; "));
    }
    return {};
  });
}

interface JobCounts {
  readonly jobs: number;
  readonly collected: number;
  readonly lost: number;
}

async function readStats(session: Session): Promise<Record<string, unknown>> {
  const reply = await callTool(session, "stats", {});
  if (reply.isError) {
    throw new Failed(`stats failed (${codeOf(reply)}): is the call log's migration applied?`);
  }
  return reply.payload;
}

function jobCounts(stats: Record<string, unknown>): JobCounts {
  const { background } = stats;
  if (
    !isRecord(background) ||
    typeof background.jobs !== "number" ||
    typeof background.collected !== "number" ||
    typeof background.lost !== "number"
  ) {
    throw new Failed("stats says nothing about background jobs: is this deploy the newest code?");
  }
  return { jobs: background.jobs, collected: background.collected, lost: background.lost };
}

const START_HINTS: Readonly<Record<string, string>> = {
  background_unavailable: ": the job class or the log's newest migration is missing. Run the deploy again",
  too_many_jobs: ": this account has jobs running. Wait for them and run the check again",
};

/**
 * The checks that need a sign-in: the tool list, then one background job from
 * start to erasure. `token` is an access token for an account on the allowlist.
 * Returns the commit the server says it runs, if it says one.
 */
export async function checkSignedIn(deps: LiveDeps, token: string): Promise<string | undefined> {
  const session: Session = { deps, token, requests: 0 };

  await attempt(deps, "the tool list has get_review and `background`", async () => {
    const result = await rpc(session, "tools/list", {});
    const tools = isRecord(result) && Array.isArray(result.tools) ? (result.tools as unknown[]) : [];
    const byName = new Map<string, Record<string, unknown>>();
    for (const tool of tools) {
      if (isRecord(tool) && typeof tool.name === "string") {
        byName.set(tool.name, tool);
      }
    }
    const missing = TOOLS.filter((name) => !byName.has(name));
    if (missing.length > 0) {
      throw new Failed(`the tool list lacks ${missing.join(", ")}: is this deploy the newest code?`);
    }
    const without = MODEL_TOOLS.filter((name) => {
      const schema = byName.get(name)?.inputSchema;
      return !(isRecord(schema) && isRecord(schema.properties) && "background" in schema.properties);
    });
    if (without.length > 0) {
      throw new Failed(`${without.join(", ")} cannot be run in the background on this server`);
    }
    return { tools: byName.size };
  });

  // Read before the job, so the last check can tell that this job was logged.
  let before: JobCounts | undefined;
  let beforeProblem = "the job log could not be read before the job";
  let commit: string | undefined;
  await attempt(deps, "stats says which version is running", async () => {
    const stats = await readStats(session);
    try {
      before = jobCounts(stats);
    } catch (error) {
      beforeProblem = problemOf(error);
    }
    const { server } = stats;
    if (!isRecord(server) || typeof server.version !== "string") {
      throw new Failed("stats does not say which version is running: is this deploy the newest code?");
    }
    commit =
      typeof server.commit === "string" && /^[0-9a-f]{7,64}$/.test(server.commit) ? server.commit : undefined;
    return { version: server.version.slice(0, 40), commit: commit ?? null };
  });

  let ticket = "";
  let budgetMs = 0;
  let startedAt = 0;
  const started = await attempt(deps, "a background call returns a ticket at once", async () => {
    startedAt = deps.now();
    const reply = await callTool(session, "independent_view", {
      question: QUESTION,
      effort: "low",
      background: true,
    });
    if (reply.isError) {
      const code = codeOf(reply);
      throw new Failed(`the server started no job (${code})${START_HINTS[code] ?? ""}`);
    }
    const { payload } = reply;
    if (payload.status !== "started" || typeof payload.ticket !== "string" || !TICKET.test(payload.ticket)) {
      throw new Failed("the server did not return a ticket");
    }
    if (typeof payload.budget_s !== "number" || !(payload.budget_s > 0)) {
      throw new Failed("the server did not say how long the job may run");
    }
    ticket = payload.ticket;
    budgetMs = payload.budget_s * 1000;
    return { budget_s: payload.budget_s, answered_in_ms: deps.now() - startedAt };
  });
  if (!started) {
    for (const check of [
      "get_review hands over the result",
      "the result is handed over once more within the minute",
      "a ticket with the wrong key gets nothing",
      "the result is erased a minute after it was collected",
      "the job is in the log",
    ]) {
      notRun(deps, check, "no job was started");
    }
    return commit;
  }

  let collectedAt = 0;
  const collected = await attempt(deps, "get_review hands over the result", async () => {
    let polls = 0;
    let soft = 0;
    for (;;) {
      if (deps.now() - startedAt > budgetMs + BUDGET_MARGIN_MS) {
        throw new Failed("the job did not end within its time budget");
      }
      if (polls > 0) {
        await deps.sleep(POLL_PAUSE_MS);
      }
      polls += 1;
      let reply: ToolReply;
      try {
        reply = await callTool(session, "get_review", { ticket });
      } catch (error) {
        // A call that did not get through loses nothing: the same ticket is presented again.
        soft += 1;
        if (error instanceof Failed || soft > SOFT_RETRIES) {
          throw error;
        }
        continue;
      }
      if (reply.isError) {
        const code = codeOf(reply);
        soft += 1;
        if (code === "collect_failed" && soft <= SOFT_RETRIES) {
          continue;
        }
        throw new Failed(`the job handed over no result (${code})`);
      }
      const { payload } = reply;
      if (payload.status === "running") {
        deps.note(`the job is still running after ${Math.round((deps.now() - startedAt) / 1000)} s`);
        continue;
      }
      if (payload.status !== "done" || !isRecord(payload.result)) {
        throw new Failed("get_review answered in a form this check does not know");
      }
      collectedAt = deps.now();
      const { result } = payload;
      if (result.response === null || result.response === undefined) {
        const why = result.empty_answer === true ? "empty_answer" : "parse_failed";
        throw new Failed(`the job ended, but the model's reply held nothing usable (${why})`);
      }
      return { polls, job_took_ms: collectedAt - startedAt, ...describeResult(result) };
    }
  });

  if (collectedAt === 0) {
    notRun(deps, "the result is handed over once more within the minute", "no result was collected");
    notRun(deps, "the result is erased a minute after it was collected", "no result was collected");
  } else {
    await attempt(deps, "the result is handed over once more within the minute", async () => {
      const reply = await callTool(session, "get_review", { ticket });
      if (reply.isError || reply.payload.status !== "done") {
        const what = reply.isError ? codeOf(reply) : "not done";
        throw new Failed(`a second get_review within the minute was not given the result (${what})`);
      }
      return {};
    });
  }

  await attempt(deps, "a ticket with the wrong key gets nothing", async () => {
    const reply = await callTool(session, "get_review", { ticket: withAnotherKey(ticket), wait_s: 0 });
    if (!reply.isError) {
      throw new Failed("A TICKET WITH THE WRONG KEY WAS ANSWERED. Treat this as a security fault");
    }
    const code = codeOf(reply);
    if (code !== "job_not_found") {
      throw new Failed(`a ticket with the wrong key was answered ${code}, not job_not_found`);
    }
    return {};
  });

  if (collectedAt !== 0) {
    await attempt(deps, "the result is erased a minute after it was collected", async () => {
      const due = collectedAt + ERASE_AFTER_MS + ERASE_MARGIN_MS;
      deps.note(`waiting ${Math.ceil(Math.max(0, due - deps.now()) / 1000)} s for the result to be erased`);
      await deps.sleep(Math.max(0, due - deps.now()));
      for (let tries = 1; ; tries += 1) {
        const reply = await callTool(session, "get_review", { ticket, wait_s: 0 });
        const after = Math.round((deps.now() - collectedAt) / 1000);
        if (reply.isError && codeOf(reply) === "job_not_found") {
          return { gone_within_s: after };
        }
        if (reply.isError) {
          throw new Failed(`get_review answered ${codeOf(reply)}, not job_not_found, after the minute`);
        }
        if (tries >= ERASE_TRIES) {
          throw new Failed(`the result was still handed over ${after} s after it was collected`);
        }
        await deps.sleep(ERASE_RETRY_MS);
      }
    });
  }

  await attempt(deps, "the job is in the log", async () => {
    if (before === undefined) {
      throw new Failed(beforeProblem);
    }
    const after = jobCounts(await readStats(session));
    if (after.jobs < before.jobs + 1) {
      throw new Failed("the log does not show the job: is the newest migration applied?");
    }
    if (collected && after.collected < before.collected + 1) {
      throw new Failed("the log does not show that the result was collected");
    }
    if (after.lost > before.lost) {
      throw new Failed(`the log shows ${after.lost - before.lost} more lost job(s) than before the check`);
    }
    return { jobs_logged: after.jobs, lost_jobs: after.lost };
  });
  return commit;
}
