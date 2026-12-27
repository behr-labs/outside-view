// Shared test helpers. Everything here is invented: accounts, clients, keys.

import { createExecutionContext, waitOnExecutionContext } from "cloudflare:test";
import { env } from "cloudflare:workers";
import { type ClientPreset, clientKey, clientRecord } from "../scripts/lib/client-record.ts";
import { handleRequest } from "../src/app.ts";
import { s256 } from "../src/github.ts";

export const ORIGIN = "https://worker.example";
export const CLIENT_REDIRECT = "https://client.example/callback";
export const ALLOWED_ID = 4242;
export const OTHER_ID = 777;

export interface Outbound {
  url: string;
  method: string;
  headers: Headers;
  body: string;
}

export interface World {
  env: Env;
  outbound: Outbound[];
  /** The numeric ID the fake GitHub reports for whoever signs in. */
  githubId: number;
  /** What the fake model provider answers. It is given the request, so a slow model can wait on its signal. */
  modelReply: (init?: RequestInit) => Response | Promise<Response>;
  fetch: typeof fetch;
}

export function makeWorld(userConfig: unknown = { allowed_github_ids: [ALLOWED_ID] }): World {
  const world: World = {
    env: {
      ...env,
      COMMIT: "test-commit",
      USER_CONFIG: typeof userConfig === "string" ? userConfig : JSON.stringify(userConfig),
      GITHUB_CLIENT_ID: "test-github-client",
      GITHUB_CLIENT_SECRET: "test-github-secret",
      OPENROUTER_API_KEY: "test-model-key",
    } as Env,
    outbound: [],
    githubId: ALLOWED_ID,
    modelReply: () => Response.json({ error: { code: 500 } }, { status: 500 }),
    fetch: (async (input: RequestInfo | URL, init?: RequestInit) => {
      const seen = {
        url: String(input),
        method: init?.method ?? "GET",
        headers: new Headers(init?.headers),
        body: typeof init?.body === "string" ? init.body : "",
      };
      world.outbound.push(seen);
      if (seen.url === "https://github.com/login/oauth/access_token") {
        return Response.json({ access_token: "test-github-token", token_type: "bearer" });
      }
      if (seen.url === "https://api.github.com/user") {
        return Response.json({ id: world.githubId, login: "ignored-login" });
      }
      if (seen.url.startsWith("https://openrouter.ai/") || seen.url.startsWith("https://eu.openrouter.ai/")) {
        return world.modelReply(init);
      }
      throw new Error(`unexpected outbound request in a test: ${seen.url}`);
    }) as typeof fetch,
  };
  return world;
}

/** A model that never answers: the call ends only when its time limit fires. */
export function neverReplies(init?: RequestInit): Promise<Response> {
  return new Promise((_resolve, reject) => {
    const signal = init?.signal;
    signal?.addEventListener("abort", () => reject(signal.reason), { once: true });
  });
}

export async function call(world: World, path: string, init: RequestInit = {}): Promise<Response> {
  const ctx = createExecutionContext();
  const response = await handleRequest(
    new Request(`${ORIGIN}${path}`, { redirect: "manual", ...init }),
    world.env,
    ctx,
    {
      fetch: world.fetch,
    },
  );
  await waitOnExecutionContext(ctx);
  return response;
}

export function cookieHeader(responses: Response[]): string {
  const jar = new Map<string, string>();
  for (const response of responses) {
    for (const cookie of response.headers.getSetCookie()) {
      const pair = cookie.split(";")[0] ?? "";
      const index = pair.indexOf("=");
      const name = pair.slice(0, index);
      const value = pair.slice(index + 1);
      if (value === "" || /max-age=0/i.test(cookie)) {
        jar.delete(name);
      } else {
        jar.set(name, value);
      }
    }
  }
  return [...jar].map(([name, value]) => `${name}=${value}`).join("; ");
}

export interface Client {
  clientId: string;
  verifier: string;
}

export const TEST_CLIENT: ClientPreset = {
  clientName: "Test <Client>",
  redirectUris: [CLIENT_REDIRECT],
  howToUse: [],
};

let clientCount = 0;

/**
 * Creates a client the way `just client` does: by storing the record that scripts/client.ts
 * builds. Every sign-in test therefore also checks that the library accepts that record.
 */
export async function createClient(world: World, preset: ClientPreset = TEST_CLIENT): Promise<Client> {
  clientCount += 1;
  const clientId = `test-client-${String(clientCount).padStart(8, "0")}`;
  const record = clientRecord(clientId, preset, Math.floor(Date.now() / 1000));
  await world.env.OAUTH_KV.put(clientKey(clientId), JSON.stringify(record));
  return { clientId, verifier: "test-verifier-".padEnd(64, "x") };
}

export async function authorizePath(client: Client, redirectUri: string = CLIENT_REDIRECT): Promise<string> {
  const query = new URLSearchParams({
    response_type: "code",
    client_id: client.clientId,
    redirect_uri: redirectUri,
    state: "client-state",
    code_challenge: await s256(client.verifier),
    code_challenge_method: "S256",
    resource: `${ORIGIN}/mcp`,
  });
  return `/authorize?${query}`;
}

export interface ConsentStep {
  /** The consent page's address, authorization request included. The form posts back to it. */
  path: string;
  page: Response;
  html: string;
  token: string;
  cookies: string;
}

export async function openConsent(world: World, client: Client): Promise<ConsentStep> {
  const path = await authorizePath(client);
  const page = await call(world, path);
  const html = await page.text();
  const token = /name="token" value="([^"]+)"/.exec(html)?.[1] ?? "";
  return { path, page, html, token, cookies: cookieHeader([page]) };
}

export async function decide(
  world: World,
  consent: ConsentStep,
  decision: "approve" | "deny",
): Promise<Response> {
  return call(world, consent.path, {
    method: "POST",
    headers: {
      "content-type": "application/x-www-form-urlencoded",
      cookie: consent.cookies,
      // What a browser sends for a form on a page that asks for no referrer.
      origin: "null",
      "sec-fetch-site": "same-origin",
    },
    body: new URLSearchParams({ token: consent.token, decision }).toString(),
  });
}

/** Runs consent and the GitHub round trip. Returns the response to GET /callback. */
export async function signIn(world: World, client: Client): Promise<Response> {
  const consent = await openConsent(world, client);
  const toGitHub = await decide(world, consent, "approve");
  const location = new URL(toGitHub.headers.get("location") ?? "");
  const state = location.searchParams.get("state") ?? "";
  return call(world, `/callback?code=test-github-code&state=${encodeURIComponent(state)}`, {
    headers: { cookie: cookieHeader([consent.page, toGitHub]) },
  });
}

/** Full sign-in for an allowed account. Returns a bearer token for /mcp. */
export async function accessToken(world: World): Promise<string> {
  const client = await createClient(world);
  const back = await signIn(world, client);
  const code = new URL(back.headers.get("location") ?? "").searchParams.get("code") ?? "";
  const response = await call(world, "/token", {
    method: "POST",
    headers: { "content-type": "application/x-www-form-urlencoded" },
    body: new URLSearchParams({
      grant_type: "authorization_code",
      code,
      redirect_uri: CLIENT_REDIRECT,
      client_id: client.clientId,
      code_verifier: client.verifier,
      resource: `${ORIGIN}/mcp`,
    }).toString(),
  });
  const body = (await response.json()) as { access_token?: string };
  if (body.access_token === undefined) {
    throw new Error(`token exchange failed: ${response.status}`);
  }
  return body.access_token;
}

/** Sends one JSON-RPC request to /mcp and returns the HTTP response and the JSON-RPC reply. */
export async function rpc(
  world: World,
  token: string | undefined,
  method: string,
  params: Record<string, unknown> = {},
): Promise<{ response: Response; message: Record<string, unknown> | undefined }> {
  const headers: Record<string, string> = {
    "content-type": "application/json",
    accept: "application/json, text/event-stream",
  };
  if (token !== undefined) {
    headers.authorization = `Bearer ${token}`;
  }
  const response = await call(world, "/mcp", {
    method: "POST",
    headers,
    body: JSON.stringify({ jsonrpc: "2.0", id: 1, method, params }),
  });
  const text = await response.text();
  let message: Record<string, unknown> | undefined;
  if ((response.headers.get("content-type") ?? "").includes("text/event-stream")) {
    for (const line of text.split("\n")) {
      if (line.startsWith("data:")) {
        const candidate = JSON.parse(line.slice(5)) as Record<string, unknown>;
        if (candidate.id === 1) {
          message = candidate;
        }
      }
    }
  } else if (text.trim().startsWith("{")) {
    message = JSON.parse(text) as Record<string, unknown>;
  }
  return { response, message };
}

/** Gives a test an empty call-log table, built from the real migration files. */
export async function migrate(db: D1Database): Promise<void> {
  await db.prepare("DROP TABLE IF EXISTS calls").run();
  await db.prepare("DROP TABLE IF EXISTS call_stages").run();
  await db.prepare("DROP TABLE IF EXISTS job_steps").run();
  const files = await Promise.all([
    import("../migrations/0001_call_log.sql?raw"),
    import("../migrations/0002_call_failures.sql?raw"),
    import("../migrations/0003_call_status.sql?raw"),
    import("../migrations/0004_effort_level.sql?raw"),
    import("../migrations/0005_background_jobs.sql?raw"),
    import("../migrations/0006_web_search.sql?raw"),
  ]);
  const statements = files
    .map((file) => file.default)
    .join("\n")
    .split("\n")
    .filter((line) => !line.trim().startsWith("--"))
    .join("\n")
    .split(";")
    .map((statement) => statement.trim())
    .filter((statement) => statement !== "");
  for (const statement of statements) {
    await db.prepare(statement).run();
  }
}

/** The model a fake provider says answered: the model asked for, or a numbered version for a "latest" alias. */
export function servedModel(requested: string): string {
  return requested === "~openai/gpt-astra-latest" ? "openai/gpt-6.3-astra-20261211" : requested;
}
