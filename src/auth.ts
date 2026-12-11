// The sign-in routes: /authorize (consent page), and /callback (return from
// GitHub). The OAuth library owns /token, /register and the metadata routes.
//
// Who may sign in is decided by one thing only: whether the GitHub account's
// immutable numeric ID is in the allowlist. An empty allowlist refuses
// everyone.
//
// Nothing is stored until an allowlisted account has signed in. The server
// keeps no record of a sign-in in progress: the consent page and the trip to
// GitHub are tied to the browser by cookies, and the authorization request
// travels in its own URL and then in a cookie. Each step validates it again
// with the OAuth library, so nothing a browser sends back is trusted. A caller
// who never signs in therefore cannot make this Worker write anything.
//
// Nothing here logs. The `code` and `state` values in the callback URL are
// credentials for one sign-in, so no URL is ever written anywhere.

import {
  AuthorizationError,
  type AuthRequest,
  authorizationErrorRedirect,
  CimdFetchError,
  type ConsentDescription,
} from "@cloudflare/workers-oauth-provider";
import { readCappedBody } from "./body.ts";
import type { UserConfig } from "./config/schema.ts";
import { fetchGitHubUserId, GitHubError, githubAuthorizeUrl, s256 } from "./github.ts";

/** What a signed-in session carries. Encrypted by the OAuth library; never the GitHub token. */
export interface AuthProps {
  readonly githubId: number;
}

export interface AuthDeps {
  readonly config: UserConfig;
  readonly fetch: typeof fetch;
}

/** True only for a numeric ID that is on the allowlist. An empty list allows nobody. */
export function isAllowedUser(githubId: unknown, allowlist: readonly number[]): githubId is number {
  return typeof githubId === "number" && Number.isSafeInteger(githubId) && allowlist.includes(githubId);
}

const PAGE_HEADERS: Readonly<Record<string, string>> = {
  "content-type": "text/html; charset=utf-8",
  "cache-control": "no-store",
  "content-security-policy":
    "default-src 'none'; style-src 'unsafe-inline'; frame-ancestors 'none'; base-uri 'none'",
  "x-frame-options": "DENY",
  "referrer-policy": "no-referrer",
  "x-content-type-options": "nosniff",
};

function escapeHtml(value: string): string {
  return value.replace(/[&<>"']/g, (char) => `&#${char.charCodeAt(0)};`);
}

function page(title: string, body: string): string {
  return `<!doctype html>
<html lang="en">
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<title>${escapeHtml(title)}</title>
<style>
body{font:16px/1.5 system-ui,sans-serif;max-width:34rem;margin:3rem auto;padding:0 1rem;color:#111;background:#fff}
h1{font-size:1.3rem}button{font:inherit;padding:.5rem 1rem;margin-right:.5rem}
.warn{border-left:4px solid #b45309;padding-left:.75rem}
@media(prefers-color-scheme:dark){body{color:#eee;background:#111}}
</style>
${body}
</html>`;
}

/** A plain page for a refusal or an expired sign-in. `message` must be fixed text. */
function messagePage(status: number, title: string, message: string, headers?: Headers): Response {
  const merged = new Headers(headers);
  for (const [name, value] of Object.entries(PAGE_HEADERS)) {
    merged.set(name, value);
  }
  return new Response(page(title, `<h1>${escapeHtml(title)}</h1><p>${escapeHtml(message)}</p>`), {
    status,
    headers: merged,
  });
}

// ---- Cookies that tie a sign-in to one browser ----
//
// A `__Host-` cookie can be set only by this exact host, over HTTPS, so no other site, and no
// other Worker on a neighbouring address, can plant or read one. SameSite=Lax keeps it off
// requests another site makes, apart from a top-level link, which is how GitHub returns the
// browser to /callback. Each cookie's name ends in a digest of the random value it belongs to,
// so two sign-ins in one browser do not disturb each other.

const CONSENT_COOKIE = "__Host-ov-consent-";
const SIGN_IN_COOKIE = "__Host-ov-signin-";
const COOKIE_ATTRIBUTES = "Path=/; Secure; HttpOnly; SameSite=Lax";
/** How long a consent page or a trip to GitHub stays usable. */
const STEP_SECONDS = 600;
/**
 * A longer authorization request is refused: it has to fit in a cookie, where each of its
 * characters can take three. Real ones are a few hundred characters.
 */
const MAX_QUERY_CHARS = 1200;
/** The consent form holds a token and a decision: a few hundred bytes. Anything larger is refused unread. */
const MAX_FORM_BYTES = 4096;

/**
 * Reads the consent form, refusing it once it passes MAX_FORM_BYTES, whatever
 * Content-Length says or whether it is sent at all. Null when it cannot be read.
 */
async function readConsentForm(request: Request): Promise<URLSearchParams | null> {
  const type = request.headers.get("content-type") ?? "";
  if (!type.toLowerCase().startsWith("application/x-www-form-urlencoded")) {
    return null;
  }
  const bytes = await readCappedBody(request, MAX_FORM_BYTES);
  if (bytes === null) {
    return null;
  }
  try {
    return new URLSearchParams(new TextDecoder("utf-8", { fatal: true, ignoreBOM: false }).decode(bytes));
  } catch {
    return null;
  }
}

const SIGN_IN_INVALID =
  "This sign-in request is not valid, has expired, was already used, or was opened in another browser. Start again from the app.";

/** A sign-in step that cannot continue. Shown as the local error page; never a redirect. */
class SignInError extends Error {
  override readonly name = "SignInError";
}

function randomToken(): string {
  const bytes = crypto.getRandomValues(new Uint8Array(32));
  return btoa(String.fromCharCode(...bytes))
    .replace(/\+/g, "-")
    .replace(/\//g, "_")
    .replace(/=+$/, "");
}

function setCookie(headers: Headers, name: string, value: string): void {
  headers.append("set-cookie", `${name}=${value}; ${COOKIE_ATTRIBUTES}; Max-Age=${STEP_SECONDS}`);
}

function clearCookie(headers: Headers, name: string): void {
  headers.append("set-cookie", `${name}=; ${COOKIE_ATTRIBUTES}; Max-Age=0`);
}

function readCookie(request: Request, name: string): string | undefined {
  for (const pair of (request.headers.get("cookie") ?? "").split(";")) {
    const index = pair.indexOf("=");
    if (index !== -1 && pair.slice(0, index).trim() === name) {
      return pair.slice(index + 1).trim();
    }
  }
  return undefined;
}

/** Compares two strings in time that depends only on their length. */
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

/** The cookie that goes with a random value: its name, from a digest of the value alone. */
async function cookieName(prefix: string, token: string): Promise<string> {
  return prefix + (await s256(token)).slice(0, 22);
}

/**
 * What the consent cookie holds: a digest of the page's token and of the authorization request the
 * page showed. An approval is accepted only with the token, from the browser the page was served
 * to, for that same request.
 */
function consentProof(token: string, query: string): Promise<string> {
  return s256(`${token}\n${query}`);
}

/** The authorization request in `query`, validated by the library against the stored client. */
function parseQuery(oauth: Env["OAUTH_PROVIDER"], origin: string, query: string): Promise<AuthRequest> {
  return oauth.parseAuthRequest(new Request(`${origin}/authorize${query}`));
}

function allowlistEmpty(): Response {
  return messagePage(
    403,
    "Sign-in is switched off",
    "This server's sign-in allowlist is empty, so nobody can sign in. Whoever deployed it must add a numeric GitHub user ID to allowed_github_ids in its configuration.",
  );
}

function consentPage(details: ConsentDescription, token: string): string {
  // Everything in `details` was chosen by whoever created the client. Every value is escaped.
  const name = escapeHtml(details.clientName);
  const loopback = details.redirectIsLoopback
    ? '<p class="warn"><strong>This sends access to an app on your computer.</strong> Continue only if you just started signing in from it.</p>'
    : "";
  // The form has no action, so it posts to this page's own address, authorization request included.
  return page(
    "Allow access?",
    `<h1>Allow ${name} to use this server?</h1>
<p>Access will be sent to <strong>${escapeHtml(details.redirectHost)}</strong>.</p>
${loopback}
<p>If you allow it, you will be asked to sign in with GitHub. Only accounts on this server's allowlist are let in.</p>
<p class="warn">The tools on this server send what the assistant passes them to outside AI model providers.</p>
<form method="post">
<input type="hidden" name="token" value="${escapeHtml(token)}">
<p><button name="decision" value="approve">Allow</button><button name="decision" value="deny">Deny</button></p>
</form>`,
  );
}

function redirect(location: string, headers?: Headers): Response {
  const merged = new Headers(headers);
  merged.set("location", location);
  merged.set("cache-control", "no-store");
  return new Response(null, { status: 302, headers: merged });
}

async function showConsent(request: Request, env: Env, deps: AuthDeps): Promise<Response> {
  if (deps.config.allowed_github_ids.length === 0) {
    return allowlistEmpty();
  }
  const url = new URL(request.url);
  if (url.search.length > MAX_QUERY_CHARS) {
    throw new SignInError("the authorization request is too long");
  }
  const oauth = env.OAUTH_PROVIDER;
  const details = await oauth.describeConsent(await oauth.parseAuthRequest(request));
  const token = randomToken();
  const headers = new Headers(PAGE_HEADERS);
  setCookie(headers, await cookieName(CONSENT_COOKIE, token), await consentProof(token, url.search));
  return new Response(consentPage(details, token), { headers });
}

async function decideConsent(request: Request, env: Env, deps: AuthDeps): Promise<Response> {
  if (deps.config.allowed_github_ids.length === 0) {
    return allowlistEmpty();
  }
  const url = new URL(request.url);
  // A second line of defence behind the token and the cookie: a browser says where a form was
  // posted from. The consent page asks for no referrer, so its own post names the origin "null";
  // older browsers send neither header. Only a post that names another site is refused.
  const postedFrom = request.headers.get("origin");
  const relation = request.headers.get("sec-fetch-site");
  if (
    (postedFrom !== null && postedFrom !== "null" && postedFrom !== url.origin) ||
    (relation !== null && relation !== "same-origin")
  ) {
    throw new SignInError("the consent form was posted from another site");
  }
  // Nobody has signed in yet, so the body is read only up to a small cap, as it arrives.
  const form = await readConsentForm(request);
  if (form === null) {
    throw new SignInError("the consent form could not be read");
  }
  const token = form.get("token");
  if (typeof token !== "string" || token === "" || url.search.length > MAX_QUERY_CHARS) {
    throw new SignInError("the consent form is incomplete");
  }
  const name = await cookieName(CONSENT_COOKIE, token);
  const proof = readCookie(request, name);
  if (proof === undefined || !sameText(proof, await consentProof(token, url.search))) {
    throw new SignInError("the consent page was not served to this browser for this request");
  }
  // The request is read from this page's own address and validated again, never taken from the form.
  const authRequest = await parseQuery(env.OAUTH_PROVIDER, url.origin, url.search);
  const headers = new Headers();
  clearCookie(headers, name);
  if (form.get("decision") !== "approve") {
    return redirect(authorizationErrorRedirect(authRequest, "access_denied"), headers);
  }

  const state = randomToken();
  const verifier = randomToken() + randomToken();
  // The cookie carries the request and the PKCE verifier through the trip to GitHub. Its name is
  // tied to `state`, so the callback finds it only in the browser that started here.
  setCookie(
    headers,
    await cookieName(SIGN_IN_COOKIE, state),
    `${verifier}.${encodeURIComponent(url.search)}`,
  );
  const location = githubAuthorizeUrl({
    clientId: env.GITHUB_CLIENT_ID,
    redirectUri: new URL("/callback", request.url).href,
    state,
    codeChallenge: await s256(verifier),
  });
  return redirect(location, headers);
}

async function finishSignIn(request: Request, env: Env, deps: AuthDeps): Promise<Response> {
  const oauth = env.OAUTH_PROVIDER;
  const url = new URL(request.url);
  const state = url.searchParams.get("state");
  if (state === null || state === "") {
    throw new SignInError("the callback has no state");
  }
  const name = await cookieName(SIGN_IN_COOKIE, state);
  const carried = readCookie(request, name);
  const dot = carried?.indexOf(".") ?? -1;
  if (carried === undefined || dot === -1) {
    throw new SignInError("this browser did not start the sign-in");
  }
  const verifier = carried.slice(0, dot);
  let query: string;
  try {
    query = decodeURIComponent(carried.slice(dot + 1));
  } catch {
    throw new SignInError("the sign-in cookie is damaged");
  }
  // A cookie is only what a browser sent. The request in it is validated like any other.
  const authRequest = await parseQuery(oauth, url.origin, query);
  const headers = new Headers();
  clearCookie(headers, name);

  const code = url.searchParams.get("code");
  if (url.searchParams.has("error") || code === null || code === "") {
    // The user declined at GitHub, or GitHub failed. Tell the client.
    return redirect(authorizationErrorRedirect(authRequest, "access_denied"), headers);
  }

  let githubId: number;
  try {
    githubId = await fetchGitHubUserId(
      { code, verifier, redirectUri: new URL("/callback", request.url).href },
      { clientId: env.GITHUB_CLIENT_ID, clientSecret: env.GITHUB_CLIENT_SECRET },
      deps.fetch,
    );
  } catch (error) {
    if (error instanceof GitHubError) {
      return messagePage(502, "Sign-in could not be completed", error.message, headers);
    }
    throw error;
  }

  if (!isAllowedUser(githubId, deps.config.allowed_github_ids)) {
    return messagePage(
      403,
      "This account is not allowed",
      "You signed in with GitHub, but that account is not on this server's allowlist. Nothing was granted.",
      headers,
    );
  }

  // The first write of a sign-in, made only for an allowlisted account.
  const props: AuthProps = { githubId };
  const { redirectTo } = await oauth.completeAuthorization({
    request: authRequest,
    userId: String(githubId),
    metadata: {},
    scope: authRequest.scope,
    props,
  });
  return redirect(redirectTo, headers);
}

/** Serves every route the OAuth library does not own. */
export async function handleAuthRoutes(request: Request, env: Env, deps: AuthDeps): Promise<Response> {
  const { pathname } = new URL(request.url);
  try {
    if (pathname === "/authorize" && request.method === "GET") {
      return await showConsent(request, env, deps);
    }
    if (pathname === "/authorize" && request.method === "POST") {
      return await decideConsent(request, env, deps);
    }
    if (pathname === "/callback" && request.method === "GET") {
      return await finishSignIn(request, env, deps);
    }
  } catch (error) {
    if (
      error instanceof SignInError ||
      error instanceof AuthorizationError ||
      error instanceof CimdFetchError
    ) {
      // Always a local page, even when the library offers `error.redirectTo`. The browser is sent
      // to a client's address only after the user has answered the consent page.
      return messagePage(400, "Sign-in could not continue", SIGN_IN_INVALID);
    }
    throw error;
  }
  return Response.json({ error: "not_found" }, { status: 404, headers: { "cache-control": "no-store" } });
}
