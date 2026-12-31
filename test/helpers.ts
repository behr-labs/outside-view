// Shared test helpers. Everything here is invented: accounts, applications, keys.

import { createExecutionContext, waitOnExecutionContext } from "cloudflare:test";
import { env } from "cloudflare:workers";
import type { AccessSession } from "../src/access.ts";
import { handleRequest } from "../src/app.ts";

export const ORIGIN = "https://worker.example";
export const OWNER = "owner@example.org";
export const OTHER = "other@example.org";
export const AUD = "a1".repeat(32);

export interface Outbound {
  url: string;
  method: string;
  headers: Headers;
  body: string;
}

export interface World {
  env: Env;
  outbound: Outbound[];
  /** What the fake model provider answers. It is given the request, so a slow model can wait on its signal. */
  modelReply: (init?: RequestInit) => Response | Promise<Response>;
  fetch: typeof fetch;
}

export function makeWorld(userConfig: unknown = {}, allowed: readonly string[] = [OWNER]): World {
  const world: World = {
    env: {
      ...env,
      COMMIT: "test-commit",
      USER_CONFIG: typeof userConfig === "string" ? userConfig : JSON.stringify(userConfig),
      ACCESS_CONFIG: JSON.stringify({ aud: AUD, allowed_emails: allowed }),
      OPENROUTER_API_KEY: "test-model-key",
    } as Env,
    outbound: [],
    modelReply: () => Response.json({ error: { code: 500 } }, { status: 500 }),
    fetch: (async (input: RequestInfo | URL, init?: RequestInit) => {
      const seen = {
        url: String(input),
        method: init?.method ?? "GET",
        headers: new Headers(init?.headers),
        body: typeof init?.body === "string" ? init.body : "",
      };
      world.outbound.push(seen);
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

/** What Cloudflare Access puts on `ctx.access` for someone who signed in. */
export function signedIn(email: unknown = OWNER, aud: unknown = AUD): AccessSession {
  return { aud, getIdentity: async () => ({ email }) };
}

/** One request to the Worker. With no `session` it is one that did not come through Access. */
export async function call(
  world: World,
  path: string,
  init: RequestInit = {},
  session?: AccessSession,
): Promise<Response> {
  const ctx = createExecutionContext();
  // The platform sets this, never the caller. Always defined here, so no test leans on a default.
  Object.defineProperty(ctx, "access", { value: session });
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

/** Sends one JSON-RPC request to /mcp and returns the HTTP response and the JSON-RPC reply. */
export async function rpc(
  world: World,
  session: AccessSession | undefined,
  method: string,
  params: Record<string, unknown> = {},
): Promise<{ response: Response; message: Record<string, unknown> | undefined }> {
  const response = await call(
    world,
    "/mcp",
    {
      method: "POST",
      headers: { "content-type": "application/json", accept: "application/json, text/event-stream" },
      body: JSON.stringify({ jsonrpc: "2.0", id: 1, method, params }),
    },
    session,
  );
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
    import("../migrations/0007_calls_by_account.sql?raw"),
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
