// The sign-in that scripts/live.ts makes to the deployed server: an ordinary
// OAuth authorization-code sign-in with PKCE, the same one an app makes, with
// the result sent to a port on this computer. Pure: no network, no files, so
// it can be unit tested.
//
// The check gets no way in of its own. It signs in through the consent page
// and GitHub like any client, as an account on the allowlist, and what it is
// given is kept in memory for one run and revoked at the end.

/** A random value as unpadded base64url. */
export function randomToken(bytes = 32): string {
  return toBase64Url(crypto.getRandomValues(new Uint8Array(bytes)));
}

function toBase64Url(bytes: Uint8Array): string {
  return btoa(String.fromCharCode(...bytes))
    .replaceAll("+", "-")
    .replaceAll("/", "_")
    .replace(/=+$/, "");
}

/** The S256 challenge that goes with a PKCE verifier. */
export async function challengeFor(verifier: string): Promise<string> {
  return toBase64Url(
    new Uint8Array(await crypto.subtle.digest("SHA-256", new TextEncoder().encode(verifier))),
  );
}

/** Raised for an address the check will not send a sign-in to. The message is fixed text. */
export class ServerAddressError extends Error {
  override readonly name = "ServerAddressError";
}

const LOOPBACK_HOSTS = new Set(["localhost", "127.0.0.1", "[::1]"]);

/**
 * The server's origin, from the address the deployer gave. Only the origin is
 * kept. HTTPS is required, except for a server on this computer (`just dev`):
 * the sign-in's result and the token travel to this address.
 */
export function serverOrigin(text: string): string {
  let url: URL;
  try {
    url = new URL(text.trim());
  } catch {
    throw new ServerAddressError("the server's address is not a URL");
  }
  if (url.username !== "" || url.password !== "") {
    throw new ServerAddressError("the server's address must not hold a user name or password");
  }
  if (url.protocol !== "https:" && !(url.protocol === "http:" && LOOPBACK_HOSTS.has(url.hostname))) {
    throw new ServerAddressError("the server's address must start with https://");
  }
  return url.origin;
}

export interface SignIn {
  /** The server's origin, from `serverOrigin`. */
  readonly origin: string;
  readonly clientId: string;
  /** Where this computer listens for the result: http://127.0.0.1:<port>/callback. */
  readonly redirectUri: string;
  /** Ties the result to this run. */
  readonly state: string;
  readonly verifier: string;
}

/** The address to open in a browser. It carries no secret: the verifier stays here. */
export async function authorizeUrl(signIn: SignIn): Promise<string> {
  const query = new URLSearchParams({
    response_type: "code",
    client_id: signIn.clientId,
    redirect_uri: signIn.redirectUri,
    state: signIn.state,
    code_challenge: await challengeFor(signIn.verifier),
    code_challenge_method: "S256",
    resource: `${signIn.origin}/mcp`,
  });
  return `${signIn.origin}/authorize?${query}`;
}

export type Callback =
  /** The sign-in came back with a code to exchange. */
  | { readonly kind: "code"; readonly code: string }
  /** The sign-in came back refused. `error` is an OAuth error code, never free text. */
  | { readonly kind: "refused"; readonly error: string }
  /** Not the answer to this run's sign-in: another path, or another `state`. */
  | { readonly kind: "other" };

function sameText(a: string, b: string): boolean {
  if (a.length !== b.length) {
    return false;
  }
  let difference = 0;
  for (let index = 0; index < a.length; index += 1) {
    difference |= a.charCodeAt(index) ^ b.charCodeAt(index);
  }
  return difference === 0;
}

/**
 * Reads a request that reached the listening port. Only a request to
 * /callback that carries this run's `state` counts: anything else on this
 * computer that finds the port gets nothing and ends nothing.
 */
export function readCallback(requestUrl: string, state: string): Callback {
  let url: URL;
  try {
    url = new URL(requestUrl, "http://127.0.0.1");
  } catch {
    return { kind: "other" };
  }
  if (url.pathname !== "/callback" || !sameText(url.searchParams.get("state") ?? "", state)) {
    return { kind: "other" };
  }
  const error = url.searchParams.get("error");
  if (error !== null) {
    return { kind: "refused", error: /^[a-z_]{1,40}$/.test(error) ? error : "unknown_error" };
  }
  const code = url.searchParams.get("code");
  if (code === null || code === "" || code.length > 2048) {
    return { kind: "other" };
  }
  return { kind: "code", code };
}

/** The form that exchanges the code for tokens. Sent to the server's /token, in the body. */
export function tokenRequest(signIn: SignIn, code: string): URLSearchParams {
  return new URLSearchParams({
    grant_type: "authorization_code",
    code,
    redirect_uri: signIn.redirectUri,
    client_id: signIn.clientId,
    code_verifier: signIn.verifier,
    resource: `${signIn.origin}/mcp`,
  });
}

export interface Tokens {
  readonly accessToken: string;
  /** Revoking this one ends the whole sign-in. Absent if the server issued none. */
  readonly refreshToken: string | undefined;
}

/** Reads the token endpoint's reply. Null for anything that holds no access token. */
export function readTokens(body: unknown): Tokens | null {
  if (typeof body !== "object" || body === null) {
    return null;
  }
  const access = "access_token" in body ? body.access_token : undefined;
  const refresh = "refresh_token" in body ? body.refresh_token : undefined;
  if (typeof access !== "string" || access === "") {
    return null;
  }
  return {
    accessToken: access,
    refreshToken: typeof refresh === "string" && refresh !== "" ? refresh : undefined,
  };
}

/**
 * The form that ends the sign-in. Given the refresh token, the server deletes
 * the grant and every token issued under it; given only an access token, that
 * token.
 */
export function revocationRequest(clientId: string, tokens: Tokens): URLSearchParams {
  return tokens.refreshToken === undefined
    ? new URLSearchParams({ token: tokens.accessToken, token_type_hint: "access_token", client_id: clientId })
    : new URLSearchParams({
        token: tokens.refreshToken,
        token_type_hint: "refresh_token",
        client_id: clientId,
      });
}
