// The sign-in that scripts/live.ts makes to the deployed server: an ordinary
// OAuth authorization-code sign-in with PKCE, the same one an app makes, with
// the result sent to a port on this computer. Pure: no network, no files, so
// it can be unit tested.
//
// Cloudflare Access is the OAuth server. The check gets no way in of its own:
// it finds Access's addresses through the deployed server, registers itself as
// a client for one run, as Claude Code does, and signs in as an account on the
// allowlist. What it is given is kept in memory and revoked at the end.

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

/**
 * A PKCE verifier whose challenge starts with a letter or a digit. Cloudflare's
 * documentation says a challenge that starts with "-" or "_" can be misread.
 */
export async function newVerifier(make: () => string = () => randomToken(48)): Promise<string> {
  for (;;) {
    const verifier = make();
    if (/^[A-Za-z0-9]/.test(await challengeFor(verifier))) {
      return verifier;
    }
  }
}

/** Raised for an address the check will not send a sign-in to. The message is fixed text. */
export class ServerAddressError extends Error {
  override readonly name = "ServerAddressError";
}

/**
 * The server's origin, from the address the deployer gave. Only the origin is
 * kept. HTTPS is required: the token travels to this address.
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
  if (url.protocol !== "https:") {
    throw new ServerAddressError("the server's address must start with https://");
  }
  return url.origin;
}

/** Where the server publishes the addresses of its OAuth server. */
export const METADATA_PATH = "/.well-known/oauth-authorization-server";

/** Access's own addresses. */
export interface Endpoints {
  readonly authorize: string;
  readonly token: string;
  readonly register: string;
  readonly revoke: string;
}

/**
 * Reads them from the published metadata. An address is taken only if it is
 * HTTPS on Cloudflare Access's own domain or on the server itself, so a server
 * that is not what it should be cannot send the sign-in anywhere else. Null
 * unless all four are there.
 */
export function readEndpoints(body: unknown, origin: string): Endpoints | null {
  if (typeof body !== "object" || body === null) {
    return null;
  }
  const published = body as Record<string, unknown>;
  const address = (name: string): string | undefined => {
    const value = published[name];
    if (typeof value !== "string") {
      return undefined;
    }
    try {
      const url = new URL(value);
      const trusted = url.origin === origin || url.hostname.endsWith(".cloudflareaccess.com");
      return trusted &&
        url.protocol === "https:" &&
        url.port === "" &&
        url.username === "" &&
        url.password === ""
        ? url.href
        : undefined;
    } catch {
      return undefined;
    }
  };
  const authorize = address("authorization_endpoint");
  const token = address("token_endpoint");
  const register = address("registration_endpoint");
  const revoke = address("revocation_endpoint");
  return authorize === undefined || token === undefined || register === undefined || revoke === undefined
    ? null
    : { authorize, token, register, revoke };
}

/** The body that registers this run as a client: public, with no secret, and only this computer's port. */
export function registrationRequest(redirectUri: string): Record<string, unknown> {
  return {
    client_name: "outside-view live check",
    redirect_uris: [redirectUri],
    grant_types: ["authorization_code", "refresh_token"],
    response_types: ["code"],
    token_endpoint_auth_method: "none",
  };
}

/** The client ID in the reply to a registration. Null for anything else. */
export function readClientId(body: unknown): string | null {
  if (typeof body !== "object" || body === null || !("client_id" in body)) {
    return null;
  }
  const id = body.client_id;
  return typeof id === "string" && /^[\x21-\x7e]{1,512}$/.test(id) ? id : null;
}

export interface SignIn {
  /** The server's origin, from `serverOrigin`. */
  readonly origin: string;
  /** Access's sign-in address, from `readEndpoints`. */
  readonly authorize: string;
  readonly clientId: string;
  /** Where this computer listens for the result: http://127.0.0.1:<port>/callback. */
  readonly redirectUri: string;
  /** Ties the result to this run. */
  readonly state: string;
  readonly verifier: string;
}

/**
 * The sign-in address. The verifier is not in it and stays here. The `state`
 * is, so the address is handed to the browser by the listener's own page
 * (`signInPages`), never as a program's argument.
 */
export async function authorizeUrl(signIn: SignIn): Promise<string> {
  const url = new URL(signIn.authorize);
  for (const [name, value] of Object.entries({
    response_type: "code",
    client_id: signIn.clientId,
    redirect_uri: signIn.redirectUri,
    state: signIn.state,
    code_challenge: await challengeFor(signIn.verifier),
    code_challenge_method: "S256",
    resource: `${signIn.origin}/mcp`,
  })) {
    url.searchParams.set(name, value);
  }
  return url.href;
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
 * /callback that carries this run's `state` counts: anything else that finds
 * the port gets nothing and ends nothing.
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

/** What the listener answers to one request, and what it learnt from it. */
export interface Page {
  readonly status: number;
  readonly text: string;
  /** Where the browser is sent on to. */
  readonly location?: string;
  /** The code the sign-in came back with. */
  readonly code?: string;
  /** The OAuth error code of a sign-in that came back refused. The listener keeps waiting. */
  readonly refused?: string;
}

/**
 * The pages of the listening port. `startPath` sends the first request for it
 * on to `address()` and no later one: a second request means that something
 * else has read the path, or that the user should start again. A refusal does
 * not end the wait, because the user can still go back and allow the sign-in.
 */
export function signInPages(
  startPath: string,
  state: string,
  address: () => string | undefined,
): (method: string | undefined, requestUrl: string) => Page {
  let opened = false;
  const nothing: Page = { status: 404, text: "Nothing here." };
  return (method, requestUrl) => {
    if (method !== "GET") {
      return nothing;
    }
    if (sameText(requestUrl, startPath)) {
      const location = address();
      if (opened || location === undefined) {
        return {
          status: 410,
          text: "This address works once and has been used. If you did not open it, stop the check and run it again.",
        };
      }
      opened = true;
      return { status: 302, text: "Going on to the sign-in page.", location };
    }
    const callback = readCallback(requestUrl, state);
    if (callback.kind === "code") {
      return {
        status: 200,
        text: "Signed in. You can close this tab and go back to the terminal.",
        code: callback.code,
      };
    }
    return callback.kind === "refused"
      ? { status: 200, text: "The sign-in was not completed. See the terminal.", refused: callback.error }
      : nothing;
  };
}

/** The form that exchanges the code for tokens. Sent to Access's token address, in the body. */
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

/** The forms that end the sign-in: the refresh token first, which can renew it, then the access token. */
export function revocationRequests(clientId: string, tokens: Tokens): readonly URLSearchParams[] {
  const form = (token: string, hint: string) =>
    new URLSearchParams({ token, token_type_hint: hint, client_id: clientId });
  return [
    ...(tokens.refreshToken === undefined ? [] : [form(tokens.refreshToken, "refresh_token")]),
    form(tokens.accessToken, "access_token"),
  ];
}

/** The form that asks for new tokens with the refresh token. Refused once the sign-in has ended. */
export function renewalRequest(clientId: string, refreshToken: string, origin: string): URLSearchParams {
  return new URLSearchParams({
    grant_type: "refresh_token",
    refresh_token: refreshToken,
    client_id: clientId,
    resource: `${origin}/mcp`,
  });
}
