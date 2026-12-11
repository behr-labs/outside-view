// Creates an OAuth client for one app, and prints the client ID to give that
// app.
//
// The server has no registration endpoint: an app can sign in only as a client
// that whoever deployed the server has created here. The client's record is
// written straight into the sign-in store (the KV namespace the first deploy
// created), in the shape the OAuth library keeps. The client is public: it has
// no secret, and every sign-in uses PKCE. The client ID is not a secret.
//
// Usage: node scripts/client.ts [claude|claude-code|live] [existing client ID]
//        (default app: claude)
//
// The ID is also saved in the private folder on this computer, so that
// `just deploy` can print it beside the connector's address. With an existing
// client ID, no client is made: the ID is checked against the sign-in store
// and saved, for a client made before IDs were saved or on another computer.
//
// Run it again to make another client. To remove one, delete its key
// (`client:<client ID>`) from the namespace in the Cloudflare dashboard.

import { CLIENT_PRESETS, isClientId, isRecordOf } from "./lib/client-record.ts";
import { fail } from "./lib/run.ts";
import { SAVED_CLIENTS_FILE, saveClient } from "./lib/saved-clients-file.ts";
import { storedClientRecord, storeNewClient, workerName } from "./lib/store-client.ts";

const app = process.argv[2] || "claude";
const existing = process.argv[3] ?? "";
const preset = CLIENT_PRESETS[app];
if (preset === undefined) {
  fail(`client: unknown app "${app}". Use one of: ${Object.keys(CLIENT_PRESETS).join(", ")}.`);
}

let clientId: string;
if (existing === "") {
  clientId = storeNewClient(preset);
  console.log(`Created a client for ${preset.clientName}.`);
} else {
  if (!isClientId(existing)) {
    fail("client: that is not a client ID. Nothing was saved.");
  }
  if (!isRecordOf(storedClientRecord(existing), existing, preset)) {
    fail(
      `client: no client with that ID made for ${preset.clientName} could be read from the sign-in store. ` +
        "Nothing was saved. If the ID is right, check that wrangler is signed in (`just login`).",
    );
  }
  clientId = existing;
  console.log(`Found the client for ${preset.clientName} in the sign-in store. No new client was made.`);
}

console.log("");
for (const line of preset.howToUse) {
  console.log(line.replace("{id}", clientId));
}
console.log("");
if (saveClient({ worker: workerName(), app, clientId })) {
  console.log(`Saved in ${SAVED_CLIENTS_FILE}: \`just deploy\` prints it from now on.`);
} else {
  console.log(`Could not save it in ${SAVED_CLIENTS_FILE}. The client itself is stored and works.`);
}
