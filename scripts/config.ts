// Validates a config file against the schema and uploads it as the
// USER_CONFIG Worker secret. Prints nothing but success or the validation
// error. The file's contents are never printed.
//
// Usage: node scripts/config.ts [file]     (default: config.json in the private folder)

import { existsSync, readFileSync } from "node:fs";
import { ConfigError, parseUserConfig, type UserConfig } from "../src/config/schema.ts";
import { SHORT_TERM_CHARS, shortDenylistEntries } from "../src/guard.ts";
import { CONFIG_FILE } from "./lib/private-files.ts";
import { capture, fail, WRANGLER } from "./lib/run.ts";

// Cloudflare limits one secret to 5 KiB (checked against the Workers limits
// documentation). Stay under it with room to spare.
const MAX_SECRET_BYTES = 5 * 1024;

const file = process.argv[2] || CONFIG_FILE;
if (!existsSync(file)) {
  fail(`config: ${file} does not exist. Copy config.example.json and edit it.`);
}

const raw = readFileSync(file, "utf8");
let parsed: UserConfig;
try {
  parsed = parseUserConfig(raw);
} catch (error) {
  if (error instanceof ConfigError) {
    fail(`config: ${error.message}`);
  }
  throw error;
}

// A short entry trips on ordinary words. Warn by number only: the terms are never printed.
const short = shortDenylistEntries(parsed.denylist);
if (short.length > 0) {
  console.log(
    `config: warning: denylist ${short.length === 1 ? "entry" : "entries"} ${short.join(", ")} ` +
      `${short.length === 1 ? "is" : "are"} shorter than ${SHORT_TERM_CHARS} characters and may match ordinary words. ` +
      "Uploading as written.",
  );
}

// Upload the file's own settings, compacted. Defaults stay in the code, so a
// later change to a default reaches deployments that did not override it.
const compact = JSON.stringify(JSON.parse(raw));
const bytes = Buffer.byteLength(compact, "utf8");
if (bytes > MAX_SECRET_BYTES) {
  fail(`config: the file is ${bytes} bytes once compacted; the limit for one secret is ${MAX_SECRET_BYTES}.`);
}

const result = capture([...WRANGLER, "secret", "put", "USER_CONFIG"], compact);
if (result.status !== 0) {
  fail("config: wrangler could not set USER_CONFIG. Run `wrangler login` and deploy the Worker first.");
}
console.log("config: USER_CONFIG is valid and has been set.");
