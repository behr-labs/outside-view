// Live check of the deployed server, run by the deployer after a deploy.
//
// `just smoke` checks the model provider from this computer and never touches
// the deployed Worker. This does the opposite: it talks only to the deployed
// Worker, the way an app does. It checks that the server answers, that a call
// with no sign-in is refused, that the tool list is the current one, and then
// runs one background call from start to finish: a ticket at once, the result
// through get_review, the result once more within the minute, nothing for a
// ticket with the wrong key, and nothing for anyone a minute after the result
// was collected. That one call is to the second model at low effort, with
// fixed, harmless test material: a few US cents.
//
// It signs in the way an app does, with no way in of its own: it opens the
// server's consent page in the browser, and you allow it and sign in with
// GitHub as an account on the allowlist. What the server gives it is held in
// this process's memory only and revoked before it exits.
//
// It prints and writes metadata only (live.json in the output directory):
// never a question, an answer, a ticket or a token.
//
// The server's address comes from OUTSIDE_VIEW_URL if set, otherwise from the
// deploy.json that `just deploy` wrote on this computer. The client it signs
// in as is made on the first run (through Wrangler, as `just client` does) and
// remembered in live-client.json in the private folder.

import { spawn } from "node:child_process";
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import { join } from "node:path";
import { CLIENT_PRESETS } from "./lib/client-record.ts";
import {
  type CheckResult,
  checkHealth,
  checkSignedIn,
  checkSignedOut,
  checkSignInRequired,
  type Http,
  type LiveDeps,
} from "./lib/live-checks.ts";
import {
  authorizeUrl,
  randomToken,
  readCallback,
  readTokens,
  revocationRequest,
  ServerAddressError,
  type SignIn,
  serverOrigin,
  type Tokens,
  tokenRequest,
} from "./lib/live-oauth.ts";
import { PRIVATE_DIR } from "./lib/private-files.ts";
import { capture, fail, outDir, writeResult } from "./lib/run.ts";
import { storeNewClient } from "./lib/store-client.ts";

const CLIENT_FILE = `${PRIVATE_DIR}/live-client.json`;
const CLIENT_ID = /^[A-Za-z0-9][A-Za-z0-9_-]{15,63}$/;
/** A get_review call waits up to 50 seconds on the server. */
const REQUEST_TIMEOUT_MS = 120_000;
/** How long the check waits for the sign-in to come back from the browser. */
const SIGN_IN_TIMEOUT_MS = 5 * 60_000;
/** A new client, and a revoked sign-in, can take about a minute to be seen everywhere. */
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

/** The client remembered for this server, if there is one. */
function rememberedClient(server: string): string | undefined {
  if (!existsSync(CLIENT_FILE)) {
    return undefined;
  }
  let stored: unknown;
  try {
    stored = JSON.parse(readFileSync(CLIENT_FILE, "utf8"));
  } catch {
    fail(`live: ${CLIENT_FILE} is not JSON. Delete it and run this again.`);
  }
  if (typeof stored !== "object" || stored === null || !("server" in stored) || !("client_id" in stored)) {
    return undefined;
  }
  return stored.server === server && typeof stored.client_id === "string" && CLIENT_ID.test(stored.client_id)
    ? stored.client_id
    : undefined;
}

function newClient(server: string): string {
  const preset = CLIENT_PRESETS.live;
  if (preset === undefined) {
    fail("live: the live client preset is missing.");
  }
  console.log("live: making a client for this check (first run for this server) ...");
  const clientId = storeNewClient(preset);
  mkdirSync(PRIVATE_DIR, { recursive: true, mode: 0o700 });
  // Not a secret: a client ID grants nothing. Kept private because it sits beside the server's address.
  writeFileSync(CLIENT_FILE, `${JSON.stringify({ server, client_id: clientId }, null, 2)}\n`, {
    mode: 0o600,
  });
  return clientId;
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
  fetch(`${server}${path}`, { ...init, redirect: "error", signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS) });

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

/** Signs in through the browser. Returns the tokens, or the fixed text of what went wrong. */
async function signIn(clientId: string): Promise<Tokens | string> {
  const state = randomToken();
  let listener: Listener;
  try {
    listener = await listen(state);
  } catch (error) {
    return error instanceof Error ? error.message : "could not listen for the sign-in";
  }
  try {
    const request: SignIn = {
      origin: server,
      clientId,
      redirectUri: listener.redirectUri,
      state,
      verifier: randomToken(48),
    };
    const url = await authorizeUrl(request);

    // The consent page answers 200 only for a client the server knows. A client made a moment
    // ago can take a while to be seen, so this is asked again before the browser is opened.
    for (let tries = 1; ; tries += 1) {
      const page = await fetch(url, { redirect: "manual", signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS) });
      await page.body?.cancel();
      if (page.status === 200) {
        break;
      }
      if (tries >= SETTLE_TRIES) {
        return (
          `the server's sign-in page answered HTTP ${page.status} for this check's client. ` +
          `If the client was deleted, delete ${CLIENT_FILE} and run this again`
        );
      }
      await sleep(SETTLE_PAUSE_MS);
    }

    console.log(
      "live: opening the sign-in page in your browser. Choose Allow, and sign in with GitHub if asked.",
    );
    console.log("live: if no page opens, open this address yourself:");
    console.log(`      ${url}`);
    openInBrowser(url);

    let code: string;
    try {
      code = await listener.code;
    } catch (error) {
      return error instanceof Error ? error.message : "the sign-in did not complete";
    }
    const response = await http("/token", {
      method: "POST",
      headers: { "content-type": "application/x-www-form-urlencoded" },
      body: tokenRequest(request, code).toString(),
    });
    let body: unknown;
    try {
      body = await response.json();
    } catch {
      body = undefined;
    }
    const tokens = response.status === 200 ? readTokens(body) : null;
    return tokens ?? `the server issued no token for the sign-in (HTTP ${response.status})`;
  } catch {
    return "the sign-in could not be completed: the server could not be reached";
  } finally {
    listener.close();
  }
}

/** Ends the sign-in on the server. True if the server took the request. */
async function signOut(clientId: string, tokens: Tokens): Promise<boolean> {
  try {
    const response = await http("/token", {
      method: "POST",
      headers: { "content-type": "application/x-www-form-urlencoded" },
      body: revocationRequest(clientId, tokens).toString(),
    });
    await response.body?.cancel();
    return response.status === 200;
  } catch {
    return false;
  }
}

const health = await checkHealth(deps);
if (health.ok) {
  const head = capture(["git", "rev-parse", "HEAD"]);
  if (head.status === 0 && health.commit !== undefined && head.stdout.trim() !== health.commit) {
    deps.note("the deployed commit is not this checkout's HEAD");
  }
  await checkSignInRequired(deps);

  const clientId = rememberedClient(server) ?? newClient(server);
  const startedAt = Date.now();
  const tokens = await signIn(clientId);
  if (typeof tokens === "string") {
    report({ check: "sign-in as an account on the allowlist", ok: false, problem: tokens });
  } else {
    report({
      check: "sign-in as an account on the allowlist",
      ok: true,
      took_s: Math.round((Date.now() - startedAt) / 1000),
    });
    try {
      await checkSignedIn(deps, tokens.accessToken);
    } finally {
      const check = "the check's own sign-in is ended";
      if (await signOut(clientId, tokens)) {
        // The server's sign-in store can take up to a minute to forget a token everywhere.
        const quiet: LiveDeps = { ...deps, report: () => undefined };
        let ended = false;
        for (let tries = 1; !ended && tries <= SETTLE_TRIES; tries += 1) {
          if (tries > 1) {
            await sleep(SETTLE_PAUSE_MS);
          }
          ended = await checkSignedOut(quiet, tokens.accessToken);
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
          problem: "the server did not take the request to end it. It runs out by itself",
        });
      }
    }
  }
}

const failures = checks.filter((result) => !result.ok).length;
const path = writeResult("live.json", {
  generated_at: new Date().toISOString(),
  deployed_commit: health.commit ?? null,
  checks,
});
console.log(`live: ${checks.length - failures} of ${checks.length} checks passed. Wrote ${path}`);
if (failures > 0) {
  process.exitCode = 1;
}
