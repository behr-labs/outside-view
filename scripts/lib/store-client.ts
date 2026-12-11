// Stores a new OAuth client in the deployed server's sign-in store, through
// Wrangler. Used by scripts/client.ts and by scripts/live.ts, which makes a
// client for itself the first time it runs.
//
// The client's record is written straight into the KV namespace the first
// deploy created, in the shape the OAuth library keeps (client-record.ts). The
// client is public: it has no secret, and every sign-in uses PKCE. The client
// ID is not a secret.

import { randomBytes } from "node:crypto";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { type ClientPreset, clientKey, clientRecord } from "./client-record.ts";
import { capture, fail, WRANGLER } from "./run.ts";

const CONFIG_FILE = "wrangler.jsonc";
const NOT_SIGNED_IN = "Run `wrangler login` and deploy the Worker first.";

/** The Worker's name in the Wrangler config. */
export function workerName(): string {
  // The config is JSON with comments, so a full parse is avoided on purpose.
  const name = /"name"\s*:\s*"([^"]+)"/.exec(readFileSync(CONFIG_FILE, "utf8"))?.[1];
  if (name === undefined) {
    fail(`no Worker name found in ${CONFIG_FILE}.`);
  }
  return name;
}

/** The sign-in store's name: Wrangler names it after the Worker and the binding. */
function namespaceTitle(): string {
  return `${workerName()}-oauth-kv`;
}

/** Looks the namespace up by name. Its ID is used for this one run and never printed or stored. */
function namespaceId(title: string): string {
  const listed = capture([...WRANGLER, "kv", "namespace", "list"]);
  if (listed.status !== 0) {
    fail(`client: wrangler could not list the KV namespaces. ${NOT_SIGNED_IN}`);
  }
  let namespaces: unknown;
  try {
    namespaces = JSON.parse(listed.stdout.slice(listed.stdout.indexOf("[")));
  } catch {
    fail("client: wrangler's list of KV namespaces could not be read.");
  }
  if (Array.isArray(namespaces)) {
    for (const entry of namespaces as unknown[]) {
      if (
        typeof entry === "object" &&
        entry !== null &&
        "title" in entry &&
        entry.title === title &&
        "id" in entry &&
        typeof entry.id === "string"
      ) {
        return entry.id;
      }
    }
  }
  return fail(`client: no KV namespace named ${title}. Deploy the Worker first.`);
}

/** Makes a client for `preset`, stores it, and returns its new ID. Exits with a message if it cannot. */
export function storeNewClient(preset: ClientPreset): string {
  const id = namespaceId(namespaceTitle());
  // 16 random bytes after a fixed first letter, so the ID never starts with a hyphen.
  const clientId = `c${randomBytes(16).toString("base64url")}`;
  const record = clientRecord(clientId, preset, Math.floor(Date.now() / 1000));

  const scratch = mkdtempSync(join(tmpdir(), "outside-view-client-"));
  let stored: boolean;
  try {
    const file = join(scratch, "client.json");
    writeFileSync(file, JSON.stringify(record), { mode: 0o600 });
    stored =
      capture([
        ...WRANGLER,
        "kv",
        "key",
        "put",
        clientKey(clientId),
        "--namespace-id",
        id,
        "--path",
        file,
        "--remote",
      ]).status === 0;
  } finally {
    rmSync(scratch, { recursive: true, force: true });
  }
  if (!stored) {
    fail(`client: wrangler could not store the client. ${NOT_SIGNED_IN}`);
  }
  return clientId;
}

/**
 * Reads the record of client `clientId` back from the sign-in store, or undefined if there is none
 * or it cannot be read. Only a `client:` key is ever read: never a sign-in or a token.
 */
export function storedClientRecord(clientId: string): unknown {
  const id = namespaceId(namespaceTitle());
  const got = capture([
    ...WRANGLER,
    "kv",
    "key",
    "get",
    clientKey(clientId),
    "--namespace-id",
    id,
    "--remote",
    "--text",
  ]);
  if (got.status !== 0) {
    return undefined;
  }
  // Wrangler may print lines of its own around the value.
  const start = got.stdout.indexOf("{");
  const end = got.stdout.lastIndexOf("}");
  if (start < 0 || end < start) {
    return undefined;
  }
  try {
    return JSON.parse(got.stdout.slice(start, end + 1));
  } catch {
    return undefined;
  }
}
