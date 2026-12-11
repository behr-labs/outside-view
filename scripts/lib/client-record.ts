// Pure logic for creating an OAuth client: the record the OAuth library keeps
// for one, and the apps a client can be made for. No I/O, so it can be unit
// tested.
//
// The server has no registration endpoint, so a client exists only when
// whoever deployed the server stores its record (scripts/client.ts). The
// record has the shape the library's own createClient() writes for a public
// client; a test compares the two, so a library upgrade that changes the shape
// fails the tests.

export interface ClientPreset {
  /** Shown on the consent page. */
  readonly clientName: string;
  /** Where the app receives the sign-in result. Matched exactly, except the port of a loopback address. */
  readonly redirectUris: readonly string[];
  /** How to give the app its client ID. `{id}` stands for the ID. */
  readonly howToUse: readonly string[];
}

export const CLIENT_PRESETS: Readonly<Record<string, ClientPreset>> = {
  // claude.ai on the web, the desktop app and the mobile apps share one callback. Anthropic
  // documents the claude.ai address; the claude.com one is there in case the callback moves to
  // the domain the rest of the product moved to.
  claude: {
    clientName: "Claude",
    redirectUris: ["https://claude.ai/api/mcp/auth_callback", "https://claude.com/api/mcp/auth_callback"],
    howToUse: [
      "In claude.ai: Settings > Connectors > Add custom connector.",
      'Under "OAuth client", choose your own OAuth client and enter this client ID:',
      "  {id}",
      "Leave the client secret empty.",
    ],
  },
  // Claude Code listens on a port of its own choosing on this computer.
  "claude-code": {
    clientName: "Claude Code",
    redirectUris: ["http://localhost/callback", "http://127.0.0.1/callback"],
    howToUse: [
      "Add the server to Claude Code with this client ID:",
      "  claude mcp add --transport http --client-id {id} outside-view <connector URL>",
    ],
  },
  // scripts/live.ts, the check of the deployed server. It listens on a port of its own choosing on
  // this computer for the length of one sign-in, and makes this client for itself the first time.
  live: {
    clientName: "Live check (just live)",
    redirectUris: ["http://127.0.0.1/callback"],
    howToUse: [
      "`just live` makes and remembers this client itself. To use this one instead, put its ID as",
      "`client_id` in live-client.json in the private folder:",
      "  {id}",
    ],
  },
};

/** The record as the library stores it under `client:<clientId>`. */
export interface ClientRecord {
  readonly clientId: string;
  readonly redirectUris: readonly string[];
  readonly clientName: string;
  readonly grantTypes: readonly string[];
  readonly responseTypes: readonly string[];
  readonly registrationDate: number;
  readonly tokenEndpointAuthMethod: "none";
  readonly authMethodExplicit: true;
}

// It starts with a letter or digit, so that it is never read as an option on a command line.
const CLIENT_ID_PATTERN = /^[A-Za-z0-9][A-Za-z0-9_-]{15,63}$/;

/** Whether `text` has the form of a client ID. */
export function isClientId(text: string): boolean {
  return CLIENT_ID_PATTERN.test(text);
}

/**
 * Whether `value`, read back from the sign-in store, is the record of client `clientId` made for
 * `preset`: the same ID, no secret, and exactly the preset's redirect addresses. A client made for
 * another app is not, so it cannot be saved under the wrong name.
 */
export function isRecordOf(value: unknown, clientId: string, preset: ClientPreset): boolean {
  if (typeof value !== "object" || value === null) {
    return false;
  }
  const record = value as Record<string, unknown>;
  const uris = record.redirectUris;
  return (
    record.clientId === clientId &&
    // A public client: the instructions say to leave the secret empty.
    record.tokenEndpointAuthMethod === "none" &&
    Array.isArray(uris) &&
    uris.length === preset.redirectUris.length &&
    preset.redirectUris.every((uri) => uris.includes(uri))
  );
}

/** The storage key of a client's record. */
export function clientKey(clientId: string): string {
  return `client:${clientId}`;
}

/**
 * Builds the record of a public client: no secret, so every sign-in must use PKCE. `clientId`
 * must be random; it is not a secret, and knowing it grants nothing. `now` is in seconds.
 */
export function clientRecord(clientId: string, preset: ClientPreset, now: number): ClientRecord {
  if (!CLIENT_ID_PATTERN.test(clientId)) {
    throw new Error(
      "a client ID is 16 to 64 letters, digits, hyphens or underscores, and starts with a letter or digit",
    );
  }
  return {
    clientId,
    redirectUris: [...preset.redirectUris],
    clientName: preset.clientName,
    grantTypes: ["authorization_code", "refresh_token"],
    responseTypes: ["code"],
    registrationDate: now,
    tokenEndpointAuthMethod: "none",
    authMethodExplicit: true,
  };
}
