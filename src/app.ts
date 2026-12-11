// Request routing.
//
// `GET /health` needs no sign-in. Everything else goes through the OAuth
// provider: it serves the OAuth flow's own endpoints (metadata, token), hands
// /authorize and /callback to the sign-in routes, and lets a request reach
// /mcp only with a valid access token.
//
// There is no client registration endpoint. A client is created by whoever
// deployed the server (scripts/client.ts), so a caller who has not signed in
// can make this Worker store nothing.
//
// Security invariants (see README.md): no request or response body is ever
// logged or stored, and no content travels in a URL. This file and everything
// it calls is free of console output.

import { OAuthError, OAuthProvider } from "@cloudflare/workers-oauth-provider";
import { type AuthProps, handleAuthRoutes, isAllowedUser } from "./auth.ts";
import { readCappedBody } from "./body.ts";
import { NAME, VERSION } from "./config/meta.ts";
import { ConfigError, parseUserConfig, type UserConfig } from "./config/schema.ts";
import { handleMcp } from "./mcp.ts";

export interface AppDeps {
  /** Used for every outbound call, so tests can replace the network. */
  readonly fetch: typeof fetch;
}

const NO_STORE = { "cache-control": "no-store" } as const;

/** A token request is a few hundred bytes. */
const MAX_TOKEN_BODY_BYTES = 8192;

function json(status: number, body: object): Response {
  return Response.json(body, { status, headers: NO_STORE });
}

/** The only route that needs no sign-in. Returns name, version and commit, nothing else. */
function health(env: Env): Response {
  return json(200, { name: NAME, version: VERSION, commit: env.COMMIT });
}

function provider(request: Request, config: UserConfig, deps: AppDeps): OAuthProvider<Env> {
  const origin = new URL(request.url).origin;
  return new OAuthProvider<Env>({
    // Every token is bound to this URL. It is derived from the request, so no
    // deployment address is ever written into the repo.
    resourceMetadata: { resource: `${origin}/mcp` },
    apiRoute: "/mcp",
    apiHandler: {
      fetch(apiRequest: Request, env: Env, ctx: ExecutionContext): Promise<Response> | Response {
        // The token is valid. Check the allowlist again, so that removing an
        // ID from the configuration takes effect at once.
        const props = ctx.props as Partial<AuthProps> | undefined;
        if (!isAllowedUser(props?.githubId, config.allowed_github_ids)) {
          return json(403, { error: "forbidden", message: "This account is not on the server's allowlist." });
        }
        if (typeof env.OPENROUTER_API_KEY !== "string" || env.OPENROUTER_API_KEY === "") {
          return json(500, { error: "server_misconfigured", message: "OPENROUTER_API_KEY is not set." });
        }
        return handleMcp(apiRequest, {
          config,
          apiKey: env.OPENROUTER_API_KEY,
          fetch: deps.fetch,
          db: env.DB,
          principal: String(props?.githubId),
          waitUntil: (work) => ctx.waitUntil(work),
          jobs: env.JOBS,
        });
      },
    },
    defaultHandler: {
      fetch(authRequest: Request, env: Env): Promise<Response> {
        return handleAuthRoutes(authRequest, env, { config, fetch: deps.fetch });
      },
    },
    authorizeEndpoint: "/authorize",
    tokenEndpoint: "/token",
    // Runs before any token is issued, for a first code exchange and for every refresh. The
    // allowlist is checked here too, so that an account taken off it cannot keep a session alive
    // by refreshing. On `invalid_grant` the library also deletes the grant, so a refused account
    // is refused once and then has nothing left to present.
    tokenExchangeCallback: ({ props }) => {
      const granted = props as Partial<AuthProps> | undefined;
      if (!isAllowedUser(granted?.githubId, config.allowed_github_ids)) {
        throw new OAuthError("invalid_grant", {
          description: "This account is not on the server's allowlist.",
        });
      }
    },
    // An explicit `undefined` tells the library that client records do not expire, so it never
    // renews one. Its default would rewrite a record left by an earlier version's registration
    // endpoint on any token request from that client, including a revocation request that needs
    // no sign-in. Such a record still runs out on the expiry it was stored with. The library
    // documents the explicit `undefined`, but its type leaves it out, hence the cast.
    clientRegistrationTTL: undefined as unknown as number,
    // The library's default writes protocol errors to the console. This
    // Worker writes nothing to the console at all.
    onError: () => undefined,
  });
}

export async function handleRequest(
  request: Request,
  env: Env,
  ctx: ExecutionContext,
  deps: AppDeps = { fetch: (input, init) => fetch(input, init) },
): Promise<Response> {
  const url = new URL(request.url);
  if (request.method === "GET" && url.pathname === "/health") {
    return health(env);
  }

  // Fail closed: with a bad configuration nothing but /health is served.
  let config: UserConfig;
  try {
    config = parseUserConfig(env.USER_CONFIG);
  } catch (error) {
    if (error instanceof ConfigError) {
      return json(500, { error: "server_misconfigured", message: error.message });
    }
    throw error;
  }

  // The OAuth library reads a token request's form whole, and nobody has signed in yet. A real
  // one (a code exchange, a refresh or a revocation) is well under a kilobyte, so a larger body
  // is refused here, before the library reads it.
  let forwarded = request;
  if (request.method === "POST" && url.pathname === "/token") {
    const body = await readCappedBody(request, MAX_TOKEN_BODY_BYTES);
    if (body === null) {
      return json(413, { error: "invalid_request", error_description: "The request body is too large." });
    }
    forwarded = new Request(request, { body });
  }

  return provider(forwarded, config, deps).fetch(forwarded, env, ctx);
}
