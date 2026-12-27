// Validates the file that says who may sign in and uploads it as the
// ACCESS_CONFIG Worker secret. Prints nothing but success or the validation
// error. The file's contents are never printed.
//
// Usage: node scripts/access.ts [file]     (default: access.json in the private folder)

import { existsSync, readFileSync } from "node:fs";
import { ConfigError, parseAccessConfig } from "../src/config/schema.ts";
import { ACCESS_FILE } from "./lib/private-files.ts";
import { capture, fail, WRANGLER } from "./lib/run.ts";

// Cloudflare limits one secret to 5 KiB.
const MAX_SECRET_BYTES = 5 * 1024;

const file = process.argv[2] || ACCESS_FILE;
if (!existsSync(file)) {
  fail(`access: ${file} does not exist. Copy access.example.json and edit it (INSTALL.md, step 5).`);
}

const raw = readFileSync(file, "utf8");
try {
  parseAccessConfig(raw);
} catch (error) {
  if (error instanceof ConfigError) {
    fail(`access: ${error.message}`);
  }
  throw error;
}

const compact = JSON.stringify(JSON.parse(raw));
if (Buffer.byteLength(compact, "utf8") > MAX_SECRET_BYTES) {
  fail(`access: the file is over the limit for one secret, ${MAX_SECRET_BYTES} bytes.`);
}
if (capture([...WRANGLER, "secret", "put", "ACCESS_CONFIG"], compact).status !== 0) {
  fail("access: wrangler could not set ACCESS_CONFIG. Run `wrangler login` and deploy the Worker first.");
}
console.log("access: ACCESS_CONFIG is valid and has been set.");
