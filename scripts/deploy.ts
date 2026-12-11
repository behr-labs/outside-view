// Deploys exactly the committed code on main.
//
// Refuses a working tree with uncommitted changes and any branch but main,
// applies pending D1 migrations if the config declares a database, deploys
// with the commit passed to the Worker as a variable, then prints the Worker
// URL, what the connector dialog in claude.ai asks for (the connector URL and
// the client ID `just client` saved on this computer) and the three values a
// GitHub OAuth app needs. The addresses are written to deploy.json in the
// output directory.
//
// It prints all of this on every deploy, so the instructions are always in
// one place. It never makes a client: that is `just client`.
//
// Wrangler runs without a terminal attached on purpose: when it creates KV or
// D1 resources interactively it writes their IDs back into wrangler.jsonc, and
// resource IDs must stay out of tracked files.

import { existsSync, mkdtempSync, readdirSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { capture, fail, WRANGLER, writeResult } from "./lib/run.ts";
import { connectorInstructions, savedClientId } from "./lib/saved-clients.ts";
import { loadSavedClients } from "./lib/saved-clients-file.ts";
import { workerName } from "./lib/store-client.ts";

const CONFIG_FILE = "wrangler.jsonc";
const MIGRATIONS_DIR = "migrations";
const OAUTH_APP_NAME = "Outside View";

function git(args: readonly string[]): string {
  const result = capture(["git", ...args]);
  if (result.status !== 0) {
    fail(`deploy: git ${args[0] ?? ""} failed.`);
  }
  return result.stdout.trim();
}

/** Runs Wrangler detached from the terminal and relays what it printed. */
function wrangler(args: readonly string[], extraEnv: Readonly<Record<string, string>> = {}): number {
  const result = capture([...WRANGLER, ...args], undefined, extraEnv);
  process.stdout.write(result.stdout);
  process.stderr.write(result.stderr);
  return result.status;
}

function d1DatabaseName(): string | undefined {
  // The config is JSON with comments, so a full parse is avoided on purpose.
  const match = /"database_name"\s*:\s*"([^"]+)"/.exec(readFileSync(CONFIG_FILE, "utf8"));
  return match?.[1];
}

function hasMigrations(): boolean {
  return existsSync(MIGRATIONS_DIR) && readdirSync(MIGRATIONS_DIR).some((name) => name.endsWith(".sql"));
}

function deployedUrl(outputFile: string): string | undefined {
  if (!existsSync(outputFile)) {
    return undefined;
  }
  for (const line of readFileSync(outputFile, "utf8").split("\n")) {
    if (line.trim() === "") {
      continue;
    }
    let entry: unknown;
    try {
      entry = JSON.parse(line);
    } catch {
      continue;
    }
    if (typeof entry !== "object" || entry === null || !("type" in entry) || entry.type !== "deploy") {
      continue;
    }
    if ("targets" in entry && Array.isArray(entry.targets)) {
      const target = entry.targets.find((value): value is string => typeof value === "string");
      if (target !== undefined) {
        return target.startsWith("http") ? target : `https://${target}`;
      }
    }
  }
  return undefined;
}

const branch = git(["rev-parse", "--abbrev-ref", "HEAD"]);
if (branch !== "main") {
  fail(`deploy: refusing to deploy from "${branch}". Switch to main.`);
}
if (git(["status", "--porcelain"]) !== "") {
  fail("deploy: the working tree has uncommitted changes. Commit or stash them first.");
}
const commit = git(["rev-parse", "HEAD"]);
// Read before anything is deployed: the saved client IDs are kept by Worker name.
const worker = workerName();

const scratch = mkdtempSync(join(tmpdir(), "outside-view-deploy-"));
const outputFile = join(scratch, "wrangler-output.ndjson");
try {
  const status = wrangler(["deploy", "--var", `COMMIT:${commit}`], { WRANGLER_OUTPUT_FILE_PATH: outputFile });
  if (status !== 0) {
    fail("deploy: wrangler deploy failed. If you are not signed in, run `wrangler login` first.");
  }

  // Migrations run after the deploy because the deploy is what creates the
  // database the first time. Schema changes must therefore be additive.
  const database = d1DatabaseName();
  if (database !== undefined && hasMigrations()) {
    if (wrangler(["d1", "migrations", "apply", database, "--remote"]) !== 0) {
      fail("deploy: the Worker is deployed but applying D1 migrations failed.");
    }
  }

  if (git(["status", "--porcelain"]) !== "") {
    fail(`deploy: the deploy changed tracked files. Check ${CONFIG_FILE} and discard resource IDs with git.`);
  }

  const url = deployedUrl(outputFile);
  if (url === undefined) {
    fail("deploy: the Worker is deployed, but its URL was not found in Wrangler's output.");
  }
  const result = {
    commit,
    worker_url: url,
    connector_url: `${url}/mcp`,
    github_oauth_app: {
      application_name: OAUTH_APP_NAME,
      homepage_url: url,
      authorization_callback_url: `${url}/callback`,
    },
  };
  const path = writeResult("deploy.json", result);

  console.log("");
  console.log(`Worker URL:     ${result.worker_url}`);
  console.log(`Connector URL:  ${result.connector_url}`);
  console.log("");
  const saved = loadSavedClients();
  for (const line of connectorInstructions({
    connectorUrl: result.connector_url,
    claudeClientId: savedClientId(saved, worker, "claude"),
    claudeCodeClientId: savedClientId(saved, worker, "claude-code"),
  })) {
    console.log(line);
  }
  console.log("");
  console.log("GitHub OAuth app, first setup only (Settings > Developer settings > OAuth Apps > New):");
  console.log(`  Application name:            ${result.github_oauth_app.application_name}`);
  console.log(`  Homepage URL:                ${result.github_oauth_app.homepage_url}`);
  console.log(`  Authorization callback URL:  ${result.github_oauth_app.authorization_callback_url}`);
  console.log("");
  console.log(`Written to ${path}`);
} finally {
  rmSync(scratch, { recursive: true, force: true });
}
