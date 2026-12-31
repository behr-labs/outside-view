// Live check of the deployed server, run by the deployer after a deploy.
//
// `just smoke` checks the model provider from this computer and never touches
// the deployed Worker. This does the opposite: it talks only to the deployed
// Worker, the way an app does. It checks that a stranger is turned away by
// Cloudflare Access on every address, that the tool list is the current one and
// which commit is running. Then it runs one background call from start to
// finish: a ticket at once, the result through get_review, the result once more
// within the minute, nothing for a ticket with the wrong key, and nothing for
// anyone a minute after the result was collected. That one call is to the second model at low effort, with
// fixed, harmless test material: a few US cents.
//
// It signs in the way an app does, with no way in of its own: it registers
// itself with Cloudflare Access as a client for this one run and opens the
// sign-in page in the browser, and you allow it as an account on the
// allowlist. That needs loopback clients allowed on the Access application.
// What it is given is held in this process's memory only and revoked before it
// exits.
//
// It prints and writes metadata only (live.json in the output directory):
// never a question, an answer, a ticket or a token.
//
// The server's address comes from OUTSIDE_VIEW_URL if set, otherwise from the
// deploy.json that `just deploy` wrote on this computer.

import { spawn } from "node:child_process";
import { readFileSync } from "node:fs";
import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import { join } from "node:path";
import {
  type CheckResult,
  checkSignedIn,
  checkSignInEnds,
  checkStrangers,
  type Http,
  type LiveDeps,
} from "./lib/live-checks.ts";
import {
  authorizeUrl,
  type Endpoints,
  METADATA_PATH,
  newVerifier,
  randomToken,
  readClientId,
  readEndpoints,
  readTokens,
  registrationRequest,
  ServerAddressError,
  type SignIn,
  serverOrigin,
  signInPages,
  type Tokens,
  tokenRequest,
} from "./lib/live-oauth.ts";
import { capture, fail, outDir, writeResult } from "./lib/run.ts";

/** A get_review call waits up to 50 seconds on the server. */
const REQUEST_TIMEOUT_MS = 120_000;
/** How long the check waits for the sign-in to come back from the browser. */
const SIGN_IN_TIMEOUT_MS = 5 * 60_000;

const sleep = (ms: number): Promise<void> => new Promise((resolve) => setTimeout(resolve, ms));

function origin(): string {
  let address = process.env.OUTSIDE_VIEW_URL?.trim() ?? "";
  if (address === "") {
    const file = join(outDir(), "deploy.json");
    try {
      const deployed: unknown = JSON.parse(readFileSync(file, "utf8"));
      if (typeof deployed === "object" && deployed !== null && "worker_url" in deployed) {
        address = typeof deployed.worker_url === "string" ? deployed.worker_url : "";
      }
    } catch {
      address = "";
    }
    if (address === "") {
      fail(
        `live: no server address. Run \`just deploy\` on this computer first (it writes ${file}), ` +
          "or set OUTSIDE_VIEW_URL to the Worker URL.",
      );
    }
  }
  try {
    return serverOrigin(address);
  } catch (error) {
    fail(
      `live: ${error instanceof ServerAddressError ? error.message : "the server's address could not be read"}.`,
    );
  }
}

interface Listener {
  readonly redirectUri: string;
  /** Sends the browser that asks for it on to the sign-in page, once. */
  readonly startUrl: string;
  /** Sets the address `startUrl` leads to. */
  readonly leadTo: (address: string) => void;
  /** The code the sign-in came back with. Rejects with fixed text if none came. */
  readonly code: Promise<string>;
  readonly close: () => void;
}

/** Listens on this computer only, on a port the system picks, for the one answer to this run's sign-in. */
function listen(state: string): Promise<Listener> {
  return new Promise((ready, notReady) => {
    let settle: { resolve: (code: string) => void; reject: (error: Error) => void } | undefined;
    const code = new Promise<string>((resolve, reject) => {
      settle = { resolve, reject };
    });
    // A failure that arrives before anyone waits for it is still reported, by whoever waits next.
    code.catch(() => undefined);
    // The page asks for no referrer and no caching: its own address holds the sign-in's code.
    const headers = {
      "content-type": "text/plain; charset=utf-8",
      "cache-control": "no-store",
      "referrer-policy": "no-referrer",
      "x-content-type-options": "nosniff",
    };
    let address: string | undefined;
    let refused: string | undefined;
    const startPath = `/start/${randomToken()}`;
    const pageFor = signInPages(startPath, state, () => address);
    const server = createServer((request, response) => {
      const page = pageFor(request.method, request.url ?? "");
      response
        .writeHead(page.status, {
          ...headers,
          ...(page.location === undefined ? {} : { location: page.location }),
        })
        .end(`${page.text}\n`);
      if (page.refused !== undefined && refused === undefined) {
        refused = page.refused;
        console.log(`live: the sign-in was refused (${refused}). Still waiting: allow it, or press Ctrl-C.`);
      }
      if (page.code !== undefined) {
        settle?.resolve(page.code);
      }
    });
    const timer = setTimeout(
      () =>
        settle?.reject(
          new Error(
            refused === undefined
              ? "no sign-in arrived within five minutes"
              : `the sign-in was refused (${refused}) and not allowed within five minutes`,
          ),
        ),
      SIGN_IN_TIMEOUT_MS,
    );
    server.once("error", () => notReady(new Error("could not listen on this computer for the sign-in")));
    server.listen(0, "127.0.0.1", () => {
      const { port } = server.address() as AddressInfo;
      ready({
        redirectUri: `http://127.0.0.1:${port}/callback`,
        startUrl: `http://127.0.0.1:${port}${startPath}`,
        leadTo: (to) => {
          address = to;
        },
        code,
        close: () => {
          clearTimeout(timer);
          server.close();
          server.closeAllConnections();
        },
      });
    });
  });
}

// `url` becomes an argument of another program, which every account on this computer can list. It is the
// listener's own address, which works once, never the sign-in address.
function openInBrowser(url: string): void {
  const command =
    process.platform === "darwin" ? "open" : process.platform === "win32" ? undefined : "xdg-open";
  if (command === undefined) {
    return;
  }
  // Not waited for: on some desktops the opener stays attached to a browser it has just started,
  // and waiting would hold up the listener. The address is printed as well, to open by hand.
  const opener = spawn(command, [url], { stdio: "ignore", detached: true });
  opener.on("error", () => {});
  opener.unref();
}

const server = origin();
const http: Http = (path, init) =>
  // A redirect is never followed: the token goes to this server and nowhere else.
  fetch(`${server}${path}`, { redirect: "error", ...init, signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS) });

/** One request to Cloudflare Access. Gives the status and the JSON reply, if it is one. */
async function ask(
  url: string,
  init: { readonly method?: string; readonly body?: URLSearchParams | string } = {},
): Promise<{ status: number; body: unknown }> {
  const response = await fetch(url, {
    ...init,
    headers: {
      accept: "application/json",
      ...(typeof init.body === "string" ? { "content-type": "application/json" } : {}),
    },
    redirect: "error",
    signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS),
  });
  let body: unknown;
  try {
    body = await response.json();
  } catch {
    body = undefined;
  }
  return { status: response.status, body };
}

const checks: CheckResult[] = [];
function report(result: CheckResult): void {
  checks.push(result);
  const problem = typeof result.problem === "string" ? `: ${result.problem}` : "";
  console.log(`live: ${result.ok ? "ok     " : "FAILED "} ${result.check}${problem}`);
}
const deps: LiveDeps = {
  http,
  sleep,
  now: Date.now,
  report,
  note: (text) => console.log(`live:         ${text}`),
};

interface SignedIn {
  readonly clientId: string;
  readonly endpoints: Endpoints;
  readonly tokens: Tokens;
}

/** Signs in through the browser. Returns the sign-in, or the fixed text of what went wrong. */
async function signIn(): Promise<SignedIn | string> {
  const state = randomToken();
  let listener: Listener;
  try {
    listener = await listen(state);
  } catch (error) {
    return error instanceof Error ? error.message : "could not listen for the sign-in";
  }
  try {
    const metadata = await ask(`${server}${METADATA_PATH}`);
    const endpoints = metadata.status === 200 ? readEndpoints(metadata.body, server) : null;
    if (endpoints === null) {
      return "the server does not publish Cloudflare Access's sign-in: is Managed OAuth on for its application?";
    }
    const registered = await ask(endpoints.register, {
      method: "POST",
      body: JSON.stringify(registrationRequest(listener.redirectUri)),
    });
    const clientId = registered.status < 300 ? readClientId(registered.body) : null;
    if (clientId === null) {
      return (
        `Cloudflare Access did not register this check as a client (HTTP ${registered.status}): ` +
        "are loopback clients allowed on the application?"
      );
    }
    const request: SignIn = {
      origin: server,
      authorize: endpoints.authorize,
      clientId,
      redirectUri: listener.redirectUri,
      state,
      verifier: await newVerifier(),
    };
    const url = await authorizeUrl(request);
    listener.leadTo(url);

    console.log("live: opening the sign-in page in your browser. Sign in if asked, and allow the check.");
    console.log("live: if no page opens, open this address yourself:");
    console.log(`      ${url}`);
    openInBrowser(listener.startUrl);

    let code: string;
    try {
      code = await listener.code;
    } catch (error) {
      return error instanceof Error ? error.message : "the sign-in did not complete";
    }
    const issued = await ask(endpoints.token, { method: "POST", body: tokenRequest(request, code) });
    const tokens = issued.status === 200 ? readTokens(issued.body) : null;
    return tokens === null
      ? `no token was issued for the sign-in (HTTP ${issued.status})`
      : { clientId, endpoints, tokens };
  } catch {
    return "the sign-in could not be completed: the server or Cloudflare Access could not be reached";
  } finally {
    listener.close();
  }
}

let commit: string | undefined;
if (await checkStrangers(deps)) {
  const startedAt = Date.now();
  const session = await signIn();
  if (typeof session === "string") {
    report({ check: "sign-in as an account on the allowlist", ok: false, problem: session });
  } else {
    report({
      check: "sign-in as an account on the allowlist",
      ok: true,
      took_s: Math.round((Date.now() - startedAt) / 1000),
    });
    try {
      commit = await checkSignedIn(deps, session.tokens.accessToken);
      const head = capture(["git", "rev-parse", "HEAD"]);
      if (head.status === 0 && commit !== undefined && head.stdout.trim() !== commit) {
        deps.note("the deployed commit is not this checkout's HEAD");
      }
    } finally {
      const { clientId, endpoints, tokens } = session;
      await checkSignInEnds(deps, {
        origin: server,
        clientId,
        tokens,
        revoke: (body) => ask(endpoints.revoke, { method: "POST", body }),
        token: (body) => ask(endpoints.token, { method: "POST", body }),
      });
    }
  }
}

const failures = checks.filter((result) => !result.ok).length;
const path = writeResult("live.json", {
  generated_at: new Date().toISOString(),
  deployed_commit: commit ?? null,
  checks,
});
console.log(`live: ${checks.length - failures} of ${checks.length} checks passed. Wrote ${path}`);
if (failures > 0) {
  process.exitCode = 1;
}
