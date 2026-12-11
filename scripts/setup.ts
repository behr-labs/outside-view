// A first deployment from start to finish, one question at a time.
//
// It runs the same scripts the numbered steps of INSTALL.md run by hand
// (deploy, secrets, config, client), in order, and stops to explain the two
// steps no script can do: creating the GitHub OAuth app, and adding the
// connector in claude.ai. It holds no logic of its own about the deployment.
//
// Safe to run again: a step that is already done is skipped or asked about,
// never repeated blindly. So a run that stopped halfway is continued by
// running it again.
//
// It never sees a secret. The three secret values are typed into Wrangler's
// hidden prompt by scripts/secrets.ts and go straight to Cloudflare. The one
// file it writes is the settings file in the private folder, and only when
// there is none: it holds a GitHub user ID, which is public.
//
// The one request it makes itself is to GitHub's public API, to look up the
// numeric ID of a login the person typed. Typing the ID instead makes none.

import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { createInterface, type Interface } from "node:readline/promises";
import { CONFIG_FILE, PRIVATE_DIR } from "./lib/private-files.ts";
import { capture, fail, interactive, outDir, WRANGLER } from "./lib/run.ts";
import { savedClientId } from "./lib/saved-clients.ts";
import { loadSavedClients } from "./lib/saved-clients-file.ts";
import {
  accountByIdUrl,
  accountUrl,
  alreadyDeployed,
  type DeployRecord,
  firstConfigText,
  foundAccount,
  MIN_NODE_MAJOR,
  missingSecrets,
  nodeIsNewEnough,
  readAccount,
  readDeployRecord,
  readYesNo,
  secretNames,
} from "./lib/setup-plan.ts";
import { workerName } from "./lib/store-client.ts";

const STEPS = 7;
const LOOKUP_TIMEOUT_MS = 15_000;
const began = Date.now();

function step(n: number, title: string): void {
  const elapsed = Math.round((Date.now() - began) / 1000);
  console.log("");
  console.log(`Step ${n} of ${STEPS}: ${title}  (${elapsed}s so far)`);
}

function node(script: string, args: readonly string[] = []): number {
  return interactive([process.execPath, script, ...args]);
}

async function ask(terminal: Interface, question: string): Promise<string> {
  return (await terminal.question(`${question} `)).trim();
}

async function confirm(terminal: Interface, question: string, fallback: boolean): Promise<boolean> {
  const hint = fallback ? "[Y/n]" : "[y/N]";
  for (;;) {
    const answer = readYesNo(await ask(terminal, `${question} ${hint}`), fallback);
    if (answer !== undefined) {
      return answer;
    }
  }
}

function signedIn(): boolean {
  const result = capture([...WRANGLER, "whoami"]);
  return result.status === 0 && !/not authenticated/i.test(result.stdout + result.stderr);
}

function deployRecord(): DeployRecord | undefined {
  const file = join(outDir(), "deploy.json");
  return existsSync(file) ? readDeployRecord(readFileSync(file, "utf8")) : undefined;
}

function headCommit(): string {
  const result = capture(["git", "rev-parse", "HEAD"]);
  return result.status === 0 ? result.stdout.trim() : "";
}

/** Asks GitHub's public API for the account at this address. Undefined on any failure. */
async function lookUp(url: string): Promise<{ id: number; login: string } | undefined> {
  try {
    const response = await fetch(url, {
      headers: { accept: "application/vnd.github+json", "user-agent": "outside-view-setup" },
      redirect: "error",
      signal: AbortSignal.timeout(LOOKUP_TIMEOUT_MS),
    });
    return response.ok ? foundAccount(await response.json()) : undefined;
  } catch {
    return undefined;
  }
}

async function askForAccountId(terminal: Interface): Promise<number> {
  for (;;) {
    const account = readAccount(await ask(terminal, "Your GitHub login (or your numeric GitHub user ID):"));
    if (account.kind === "id") {
      // An ID is checked too: a typo, or a login made of digits, would let someone else in.
      console.log("Looking the ID up on GitHub...");
      const owner = await lookUp(accountByIdUrl(account.id));
      if (owner === undefined) {
        console.log("GitHub did not return a personal account for that ID. Type your login instead.");
        continue;
      }
      if (await confirm(terminal, `That ID is ${owner.login}. Is that you?`, false)) {
        return owner.id;
      }
      continue;
    }
    if (account.kind === "invalid") {
      console.log("That is not a GitHub login or a numeric ID. Try again.");
      continue;
    }
    console.log("Looking the account up on GitHub...");
    const found = await lookUp(accountUrl(account.login));
    if (found === undefined) {
      console.log(
        "GitHub did not return a personal account for that login. Check the spelling, or type the numeric ID " +
          `(the "id" field at https://api.github.com/users/<your-login>).`,
      );
      continue;
    }
    if (await confirm(terminal, `Found ${found.login}, user ID ${found.id}. Is that you?`, true)) {
      return found.id;
    }
  }
}

if (!nodeIsNewEnough(process.versions.node)) {
  fail(`setup: this needs Node ${MIN_NODE_MAJOR} or later; this is Node ${process.versions.node}.`);
}
if (!process.stdin.isTTY || !process.stdout.isTTY) {
  fail("setup: run this in a terminal. It asks questions and cannot run unattended.");
}
// Every step reads and writes paths relative to the repository, wherever this was started from.
process.chdir(join(import.meta.dirname, ".."));
if (!existsSync("node_modules/wrangler")) {
  fail("setup: the dependencies are not installed. Run `npm ci` first, then this again.");
}

console.log("This sets up your own deployment of outside-view. It takes about fifteen minutes.");
console.log(
  "You need a Cloudflare account (the free plan is enough), a GitHub account and an OpenRouter API key.",
);
console.log(
  "Nothing you type here is written into this folder. Stop at any time with Ctrl-C and run it again later.",
);

const terminal = createInterface({ input: process.stdin, output: process.stdout });
// Each child step takes the terminal for itself, so the prompt is paused around it.
function run(action: () => number): number {
  terminal.pause();
  try {
    return action();
  } finally {
    terminal.resume();
  }
}

try {
  step(1, "sign in to Cloudflare");
  if (signedIn()) {
    console.log("Already signed in.");
  } else {
    console.log("A browser window opens. Sign in to Cloudflare and allow Wrangler.");
    if (run(() => interactive([...WRANGLER, "login"])) !== 0 || !signedIn()) {
      fail("setup: the Cloudflare sign-in did not finish. Run this again when you are ready.");
    }
  }

  step(2, "deploy the Worker");
  let deployed = deployRecord();
  if (alreadyDeployed(deployed, headCommit())) {
    console.log("This commit is already deployed.");
  } else {
    console.log("This takes about a minute.");
    if (run(() => node("scripts/deploy.ts")) !== 0) {
      fail("setup: the deploy failed. Fix what it reported above, then run this again.");
    }
    deployed = deployRecord();
  }
  if (deployed === undefined) {
    fail(
      "setup: the deploy left no record of its addresses. Run `node scripts/deploy.ts` and read its output.",
    );
  }

  step(3, "create a GitHub OAuth app (by hand, in your browser)");
  const listed = capture([...WRANGLER, "secret", "list", "--format", "json"]);
  const missing = missingSecrets(listed.status === 0 ? secretNames(listed.stdout) : undefined);
  const needsSecrets =
    missing.length > 0 ||
    (await confirm(terminal, "The three secrets are already set. Set them again?", false));
  if (needsSecrets) {
    console.log("This is how people sign in to your deployment. Open:");
    console.log("If an earlier run already made the app, reuse it: open it at");
    console.log("  https://github.com/settings/developers");
    console.log("check the values below, and generate a new client secret there. Otherwise open");
    console.log("  https://github.com/settings/applications/new");
    console.log("and fill in exactly:");
    console.log(`  Application name:            ${deployed.appName}`);
    console.log(`  Homepage URL:                ${deployed.workerUrl}`);
    console.log(`  Authorization callback URL:  ${deployed.callbackUrl}`);
    console.log('Leave device flow off. Register the app, then press "Generate a new client secret".');
    console.log("Keep that page open: the next step asks for its client ID and client secret.");
    await ask(terminal, "Press Enter when the app exists.");
  } else {
    console.log("Skipped: the app's values are already stored.");
  }

  step(4, "store the three secrets in Cloudflare");
  if (needsSecrets) {
    console.log(
      "Paste each value when asked. Nothing shows as you type, and nothing is saved on this computer.",
    );
    console.log("  OPENROUTER_API_KEY    from https://openrouter.ai/keys (set a monthly credit limit on it)");
    console.log("  GITHUB_CLIENT_ID      from the app you just made");
    console.log("  GITHUB_CLIENT_SECRET  from the app you just made");
    if (run(() => node("scripts/secrets.ts")) !== 0) {
      fail("setup: a secret was not stored. Run this again; finished steps are skipped.");
    }
  } else {
    console.log("Skipped.");
  }

  step(5, "say who may sign in");
  if (existsSync(CONFIG_FILE)) {
    console.log(`Using your settings file, ${CONFIG_FILE}.`);
  } else {
    console.log("Only the GitHub accounts you list can use your deployment. Start with your own.");
    const id = await askForAccountId(terminal);
    mkdirSync(PRIVATE_DIR, { recursive: true, mode: 0o700 });
    // "wx": never writes over a file that appeared since the check above.
    writeFileSync(CONFIG_FILE, firstConfigText(id), { mode: 0o600, flag: "wx" });
    console.log(
      `Wrote ${CONFIG_FILE}. Other settings (models, lenses, limits) go there too: see config.example.json.`,
    );
  }
  if (run(() => node("scripts/config.ts", [CONFIG_FILE])) !== 0) {
    fail(`setup: the settings were not accepted. Correct ${CONFIG_FILE}, then run this again.`);
  }

  step(6, "make a client ID for claude.ai");
  if (savedClientId(loadSavedClients(), workerName(), "claude") !== undefined) {
    console.log("One is already saved on this computer.");
  } else if (run(() => node("scripts/client.ts", ["claude"])) !== 0) {
    fail("setup: the client was not made. Run this again; finished steps are skipped.");
  }
  const clientId = savedClientId(loadSavedClients(), workerName(), "claude");

  step(7, "add the connector in claude.ai (by hand, in your browser)");
  console.log("In claude.ai: Settings > Connectors > Add custom connector, then fill in:");
  console.log(`  URL:              ${deployed.connectorUrl}`);
  console.log(`  OAuth client ID:  ${clientId ?? "the ID printed in step 6"}`);
  console.log("  Client secret:    leave empty");
  console.log("Connect, sign in with GitHub when asked, and open a new chat. The tools are there.");
  console.log("");
  console.log("Done. Optional next steps:");
  console.log("  node scripts/live.ts    checks your deployment end to end (a few cents of model calls)");
  console.log("  node scripts/skill.ts   builds the skill that tells Claude when to ask for a second view");
  console.log("To update later: git pull, npm ci, node scripts/deploy.ts.");
} finally {
  terminal.close();
}
