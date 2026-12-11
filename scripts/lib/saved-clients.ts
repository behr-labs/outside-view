// The client IDs `just client` has made or been given on this computer, so
// that `just deploy` can print the connector's address and its client ID
// together. Pure: reading and writing the file is saved-clients-file.ts.
//
// A client ID is not a secret and grants nothing. The file is kept in the
// private folder because it says which deployment this computer looks after.
// It is a convenience and never the record: the sign-in store is. A deleted
// file costs nothing but the line in the deploy's output.

import { isClientId } from "./client-record.ts";

export interface SavedClient {
  /** The Worker's name in wrangler.jsonc: a fork with another name keeps its own IDs. */
  readonly worker: string;
  /** The app the client was made for: a key of CLIENT_PRESETS. */
  readonly app: string;
  readonly clientId: string;
}

const NAME = /^[a-z0-9][a-z0-9_-]{0,62}$/;

function savedClient(entry: unknown): SavedClient | undefined {
  if (typeof entry !== "object" || entry === null) {
    return undefined;
  }
  const { worker, app, client_id: clientId } = entry as Record<string, unknown>;
  if (typeof worker !== "string" || typeof app !== "string" || typeof clientId !== "string") {
    return undefined;
  }
  return NAME.test(worker) && NAME.test(app) && isClientId(clientId) ? { worker, app, clientId } : undefined;
}

/** Reads the file's text. Anything that is not a well-formed entry is left out: the file is a convenience. */
export function readSavedClients(text: string): readonly SavedClient[] {
  let parsed: unknown;
  try {
    parsed = JSON.parse(text);
  } catch {
    return [];
  }
  if (
    typeof parsed !== "object" ||
    parsed === null ||
    !("clients" in parsed) ||
    !Array.isArray(parsed.clients)
  ) {
    return [];
  }
  const saved: SavedClient[] = [];
  for (const entry of parsed.clients as unknown[]) {
    const client = savedClient(entry);
    if (client !== undefined) {
      saved.push(client);
    }
  }
  return saved;
}

/** The list with `client` in it, in place of what was saved for the same Worker and app. */
export function withSavedClient(saved: readonly SavedClient[], client: SavedClient): readonly SavedClient[] {
  if (savedClient({ worker: client.worker, app: client.app, client_id: client.clientId }) === undefined) {
    throw new Error("not a client that can be saved");
  }
  return [...saved.filter((entry) => entry.worker !== client.worker || entry.app !== client.app), client];
}

export function savedClientId(
  saved: readonly SavedClient[],
  worker: string,
  app: string,
): string | undefined {
  return saved.find((entry) => entry.worker === worker && entry.app === app)?.clientId;
}

/** The file's text for a list. */
export function savedClientsText(saved: readonly SavedClient[]): string {
  const clients = saved.map((entry) => ({ worker: entry.worker, app: entry.app, client_id: entry.clientId }));
  return `${JSON.stringify({ clients }, null, 2)}\n`;
}

export interface ConnectorDetails {
  readonly connectorUrl: string;
  /** The saved client for claude.ai, if `just client` has run on this computer. */
  readonly claudeClientId: string | undefined;
  /** The saved client for Claude Code, if one was made. */
  readonly claudeCodeClientId: string | undefined;
}

/** What `just deploy` prints about connecting an app: everything the dialog asks for, in one place. */
export function connectorInstructions(details: ConnectorDetails): readonly string[] {
  const lines = [
    "Custom connector in claude.ai (Settings > Connectors > Add custom connector):",
    `  URL:              ${details.connectorUrl}`,
    "  Authentication:   Sign in now",
  ];
  if (details.claudeClientId === undefined) {
    lines.push(
      "  OAuth client ID:  none saved on this computer. `just client` makes one and prints it;",
      "                    `just client claude <ID>` saves one you already have.",
    );
  } else {
    lines.push(`  OAuth client ID:  ${details.claudeClientId}`);
  }
  lines.push(
    "  Client secret:    leave empty",
    "  A connector that is already added needs nothing after a deploy. Open a new chat to see new tools.",
  );
  if (details.claudeCodeClientId !== undefined) {
    lines.push(
      "",
      "Claude Code:",
      `  claude mcp add --transport http --client-id ${details.claudeCodeClientId} outside-view ${details.connectorUrl}`,
    );
  }
  return lines;
}
