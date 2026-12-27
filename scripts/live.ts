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
  checkSignedOut,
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
  readCallback,
  readClientId,
  readEndpoints,
  readTokens,
  registrationRequest,
  revocationRequests,
  ServerAddressError,
  type SignIn,
  serverOrigin,
  type Tokens,
  tokenRequest,
} from "./lib/live-oauth.ts";
import { capture, fail, outDir, writeResult } from "./lib/run.ts";

/** A get_review call waits up to 50 seconds on the server. */
const REQUEST_TIMEOUT_MS = 120_000;
/** How long the check waits for the sign-in to come back from the browser. */
const SIGN_IN_TIMEOUT_MS = 5 * 60_000;
/** A revoked sign-in can take a while to be seen everywhere. */
const SETTLE_TRIES = 7;
const SETTLE_PAUSE_MS = 10_000;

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
  /** The code the sign-in came back with. Rejects with fixed text if it was refused or never came. */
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
    // A refusal that arrives before anyone waits for it is still reported, by whoever waits next.
    code.catch(() => undefined);
    // The page asks for no referrer and no caching: its own address holds the sign-in's code.
    const headers = {
      "content-type": "text/plain; charset=utf-8",
      "cache-control": "no-store",
      "referrer-policy": "no-referrer",
      "x-content-type-options": "nosniff",
    };
    const server = createServer((request, response) => {
      const callback =
        request.method === "GET" ? readCallback(request.url ?? "", state) : { kind: "other" as const };
      if (callback.kind === "other") {
        response.writeHead(404, headers).end("Nothing here.\n");
        return;
      }
      if (callback.kind === "refused") {
        response.writeHead(200, headers).end("The sign-in was refused. You can close this tab.\n");
        settle?.reject(new Error(`the sign-in was refused (${callback.error})`));
        return;
      }
      response
        .writeHead(200, headers)
        .end("Signed in. You can close this tab and go back to the terminal.\n");
      settle?.resolve(callback.code);
    });
    const timer = setTimeout(
      () => settle?.reject(new Error("no sign-in arrived within five minutes")),
      SIGN_IN_TIMEOUT_MS,
    );
    server.once("error", () => notReady(new Error("could not listen on this computer for the sign-in")));
    server.listen(0, "127.0.0.1", () => {
      const { port } = server.address() as AddressInfo;
      ready({
        redirectUri: `http://127.0.0.1:${port}/callback`,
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

    console.log("live: opening the sign-in page in your browser. Sign in if asked, and allow the check.");
    console.log("live: if no page opens, open this address yourself:");
    console.log(`      ${url}`);
    openInBrowser(url);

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

/** Ends the sign-in. True if every token was taken back. */
async function signOut({ clientId, endpoints, tokens }: SignedIn): Promise<boolean> {
  let ended = true;
  for (const form of revocationRequests(clientId, tokens)) {
    try {
      ended = (await ask(endpoints.revoke, { method: "POST", body: form })).status === 200 && ended;
    } catch {
      ended = false;
    }
  }
  return ended;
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
      const check = "the check's own sign-in is ended";
      if (await signOut(session)) {
        const quiet: LiveDeps = { ...deps, report: () => undefined };
        let ended = false;
        for (let tries = 1; !ended && tries <= SETTLE_TRIES; tries += 1) {
          if (tries > 1) {
            await sleep(SETTLE_PAUSE_MS);
          }
          ended = await checkSignedOut(quiet, session.tokens.accessToken);
        }
        report(
          ended
            ? { check, ok: true }
            : {
                check,
                ok: false,
                problem: "its token still opened the server a minute after it was revoked",
              },
        );
      } else {
        report({
          check,
          ok: false,
          problem: "the request to end it was not taken. It runs out by itself",
        });
      }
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
