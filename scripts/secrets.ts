// Sets the Worker secrets. Prints nothing on success.
//
// For each secret: if secrets.json in the private folder maps its name to a reference of
// the form op://vault/item/field, the value is read with the 1Password CLI
// (`op read`) and piped straight into Wrangler. Otherwise Wrangler's own
// hidden prompt asks for it. A value is never printed, logged or written to
// disk by this script.

import { loadReferences, readReference } from "./lib/references.ts";
import { capture, fail, interactive, WRANGLER } from "./lib/run.ts";

const PROVIDED = ["OPENROUTER_API_KEY", "GITHUB_CLIENT_ID", "GITHUB_CLIENT_SECRET"] as const;

function put(name: string, value: string): void {
  const result = capture([...WRANGLER, "secret", "put", name], value);
  if (result.status !== 0) {
    fail(`secrets: wrangler could not set ${name}. Run \`wrangler login\` and deploy the Worker first.`);
  }
}

const references = loadReferences();

for (const name of PROVIDED) {
  const reference = references[name];
  if (reference === undefined) {
    // No reference: let Wrangler ask, with its own hidden prompt.
    if (interactive([...WRANGLER, "secret", "put", name]) !== 0) {
      fail(`secrets: wrangler could not set ${name}.`);
    }
    continue;
  }
  put(name, readReference(name, reference));
}
