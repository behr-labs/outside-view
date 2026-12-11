// Secret references: pointers into a secret store, never the values.
//
// secrets.json in the private folder (private-dir.ts) maps a secret's name to a reference of the form
// op://vault/item/field, which the 1Password CLI resolves. scripts/lib/op-plan.ts
// decides whether the CLI runs as a service account.

import { existsSync, readFileSync } from "node:fs";
import { planOp } from "./op-plan.ts";
import { REFERENCES_FILE } from "./private-files.ts";
import { capture, fail } from "./run.ts";

export { REFERENCES_FILE };

export function loadReferences(): Record<string, string> {
  if (!existsSync(REFERENCES_FILE)) {
    return {};
  }
  const parsed: unknown = JSON.parse(readFileSync(REFERENCES_FILE, "utf8"));
  if (typeof parsed !== "object" || parsed === null || Array.isArray(parsed)) {
    fail(`${REFERENCES_FILE} must be a JSON object of name to reference.`);
  }
  const references: Record<string, string> = {};
  for (const [name, reference] of Object.entries(parsed)) {
    if (typeof reference !== "string") {
      fail(`${REFERENCES_FILE}: the reference for ${name} must be a string.`);
    }
    references[name] = reference;
  }
  return references;
}

/** Resolves a reference to its value, in memory only. Exits with a clear message on failure. */
export function readReference(name: string, reference: string): string {
  if (!reference.startsWith("op://")) {
    fail(`The reference for ${name} must start with op:// (or remove it to be prompted).`);
  }
  const plan = planOp(process.env, keychainToken);
  if (!plan.ok) {
    fail(`Could not read the reference for ${name}. ${plan.message}`);
  }
  const read = capture(["op", "read", "--no-newline", reference], undefined, plan.env);
  if (read.status !== 0 || read.stdout === "") {
    // The CLI's own message names the vault, item or field it could not find.
    // It never contains a secret value, because nothing was read.
    const reason = read.stderr.trim();
    fail(
      `Could not read the reference for ${name}.` +
        (reason === "" ? " Is the 1Password CLI signed in?" : `\n${reason}`),
    );
  }
  return read.stdout;
}

/** Reads a token from the macOS Keychain. Undefined if the item is missing or empty. */
function keychainToken(service: string): string | undefined {
  const found = capture(["/usr/bin/security", "find-generic-password", "-s", service, "-w"]);
  return found.status === 0 && found.stdout.trim() !== "" ? found.stdout.trim() : undefined;
}
