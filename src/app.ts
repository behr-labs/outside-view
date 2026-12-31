// Request routing.
//
// Cloudflare Access is in front of the whole Worker: it answers a caller who
// has not signed in, and none of this code runs for them. It is also the OAuth
// server the apps talk to, so there is no sign-in page, no token and no
// registration here. This Worker checks who Access says is calling before it
// does anything else, on every path, and serves /mcp alone. There is no public
// route, not even a health check.
//
// Security invariants (see README.md): no request or response body is ever
// logged or stored, and no content travels in a URL. This file and everything
// it calls is free of console output.

import { type AccessSession, identify, type Refusal } from "./access.ts";
import { ConfigError, parseAccessConfig, parseUserConfig } from "./config/schema.ts";
import { handleMcp } from "./mcp.ts";

export interface AppDeps {
  /** Used for every outbound call, so tests can replace the network. */
  readonly fetch: typeof fetch;
}

const REFUSED: Readonly<Record<Refusal, string>> = {
  no_access_session: "This server is reached only through its Cloudflare Access application.",
  wrong_application: "The sign-in is for another Cloudflare Access application.",
  no_identity: "The sign-in names nobody.",
  not_allowed: "This account is not on the server's allowlist.",
};

function json(status: number, body: object): Response {
  return Response.json(body, { status, headers: { "cache-control": "no-store" } });
}

/**
 * Why a message is not one an app sends, or null. The apps this server is for
 * send JSON from their own servers or from this computer's programs, never
 * from a web page, and a browser says when a page is behind a request.
 */
function refuseMessage(request: Request): Response | null {
  const site = request.headers.get("sec-fetch-site");
  if (site !== null && site !== "same-origin" && site !== "none") {
    return json(403, { error: "cross_site", message: "This server takes no requests from web pages." });
  }
  const type = request.headers.get("content-type")?.split(";")[0]?.trim().toLowerCase();
  if (request.method === "POST" && type !== "application/json") {
    return json(415, { error: "unsupported_media_type", message: "Send application/json." });
  }
  return null;
}

async function serve(request: Request, env: Env, ctx: ExecutionContext, deps: AppDeps): Promise<Response> {
  // Fail closed: with no usable list of who may sign in, nothing is served.
  const access = parseAccessConfig(env.ACCESS_CONFIG);
  const caller = await identify(ctx.access as AccessSession | undefined, access);
  if ("refused" in caller) {
    return json(403, { error: caller.refused, message: REFUSED[caller.refused] });
  }

  const config = parseUserConfig(env.USER_CONFIG);
  if (typeof env.OPENROUTER_API_KEY !== "string" || env.OPENROUTER_API_KEY === "") {
    throw new ConfigError("OPENROUTER_API_KEY is not set.");
  }
  if (new URL(request.url).pathname !== "/mcp") {
    return json(404, { error: "not_found", message: "Nothing here." });
  }
  const refused = refuseMessage(request);
  if (refused !== null) {
    return refused;
  }
  return handleMcp(request, {
    config,
    apiKey: env.OPENROUTER_API_KEY,
    fetch: deps.fetch,
    db: env.DB,
    principal: caller.email,
    commit: env.COMMIT,
    waitUntil: (work) => ctx.waitUntil(work),
    jobs: env.JOBS,
  });
}

export async function handleRequest(
  request: Request,
  env: Env,
  ctx: ExecutionContext,
  deps: AppDeps = { fetch: (input, init) => fetch(input, init) },
): Promise<Response> {
  try {
    return await serve(request, env, ctx, deps);
  } catch (error) {
    if (error instanceof ConfigError) {
      return json(500, { error: "server_misconfigured", message: error.message });
    }
    throw error;
  }
}
