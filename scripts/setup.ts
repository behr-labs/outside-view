// A first deployment from start to finish, one question at a time.
//
// It runs the same scripts the numbered steps of INSTALL.md run by hand
// (deploy, secrets, access, config), in order, and stops to explain the two
// steps no script can do: creating the Cloudflare Access application, and
// adding the connector in claude.ai. It holds no logic of its own about the deployment.
//
// Safe to run again: a step that is already done is skipped or asked about,
// never repeated blindly. So a run that stopped halfway is continued by
// running it again.
//
// It never sees a secret. The model provider's key is typed into Wrangler's
// hidden prompt by scripts/secrets.ts and goes straight to Cloudflare. The one
// file it writes is access.json in the private folder, and only when there is
// none: it holds the application's audience tag and the address that may sign
// in. It makes no request of its own.

import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { createInterface, type Interface } from "node:readline/promises";
import { accessSettings, connectorInstructions } from "./lib/connector.ts";
import { ACCESS_FILE, CONFIG_FILE, PRIVATE_DIR } from "./lib/private-files.ts";
import { capture, fail, interactive, outDir, WRANGLER } from "./lib/run.ts";
import {
  accessConfigText,
  alreadyDeployed,
  type DeployRecord,
  MIN_NODE_MAJOR,
  missingSecrets,
  nodeIsNewEnough,
  readDeployRecord,
  readYesNo,
  secretNames,
} from "./lib/setup-plan.ts";

const STEPS = 7;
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

async function askForAccess(terminal: Interface): Promise<string> {
  for (;;) {
    const aud = await ask(terminal, "The application's audience tag (AUD, 64 characters):");
    const email = await ask(terminal, "The email address you sign in with:");
    const text = accessConfigText(aud, email);
    if (text !== undefined) {
      return text;
    }
    console.log(
      "The tag has 64 characters, 0 to 9 and a to f, and the address is one whole address. Try again.",
    );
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
  "You need a Cloudflare account with Zero Trust on (its free plan is enough) and an OpenRouter API key.",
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

  step(3, "store the model provider's key in Cloudflare");
  const listed = capture([...WRANGLER, "secret", "list", "--format", "json"]);
  const missing = missingSecrets(listed.status === 0 ? secretNames(listed.stdout) : undefined);
  if (missing.length > 0 || (await confirm(terminal, "The key is already set. Set it again?", false))) {
    console.log(
      "Paste the key when asked. Nothing shows as you type, and nothing is saved on this computer.",
    );
    console.log("  OPENROUTER_API_KEY    from https://openrouter.ai/keys (set a monthly credit limit on it)");
    if (run(() => node("scripts/secrets.ts")) !== 0) {
      fail("setup: the key was not stored. Run this again; finished steps are skipped.");
    }
  } else {
    console.log("Skipped.");
  }

  step(4, "put Cloudflare Access in front of it (by hand, in your browser)");
  if (existsSync(ACCESS_FILE)) {
    console.log(`Skipped: ${ACCESS_FILE} already names an application.`);
  } else {
    console.log(
      "This is how people sign in to your deployment. Until it exists, the Worker refuses everyone.",
    );
    for (const line of accessSettings()) {
      console.log(line);
    }
    console.log(`The Worker's address is ${deployed.workerUrl}`);
    console.log("Keep the application's page open: the next step asks for its audience tag (AUD).");
    await ask(terminal, "Press Enter when the application exists.");
  }

  step(5, "say who may sign in");
  if (existsSync(ACCESS_FILE)) {
    console.log(`Using ${ACCESS_FILE}.`);
  } else {
    console.log("The Worker checks this list itself, as well as the application's own policy.");
    const text = await askForAccess(terminal);
    mkdirSync(PRIVATE_DIR, { recursive: true, mode: 0o700 });
    // "wx": never writes over a file that appeared since the check above.
    writeFileSync(ACCESS_FILE, text, { mode: 0o600, flag: "wx" });
    console.log(`Wrote ${ACCESS_FILE}.`);
  }
  if (run(() => node("scripts/access.ts", [ACCESS_FILE])) !== 0) {
    fail(`setup: that was not accepted. Correct ${ACCESS_FILE}, then run this again.`);
  }

  step(6, "upload your settings");
  if (!existsSync(CONFIG_FILE)) {
    console.log(
      "You have none, so every setting keeps its default. To change the models, lenses or limits later,",
    );
    console.log(`copy config.example.json to ${CONFIG_FILE}, edit it and run node scripts/config.ts.`);
  } else if (run(() => node("scripts/config.ts", [CONFIG_FILE])) !== 0) {
    fail(`setup: the settings were not accepted. Correct ${CONFIG_FILE}, then run this again.`);
  }

  step(7, "add the connector in claude.ai (by hand, in your browser)");
  for (const line of connectorInstructions(deployed.connectorUrl)) {
    console.log(line);
  }
  console.log("Connect, sign in when asked, and open a new chat. The tools are there.");
  console.log("");
  console.log("Done. Optional next steps:");
  console.log("  node scripts/live.ts    checks your deployment end to end (a few cents of model calls)");
  console.log("  node scripts/skill.ts   builds the skill that tells Claude when to ask for a second view");
  console.log("To update later: git pull, npm ci, node scripts/deploy.ts.");
} finally {
  terminal.close();
}
