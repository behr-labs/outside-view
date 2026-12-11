// The two GitHub calls that sign-in needs: exchange the authorization code,
// then read the signed-in account's numeric ID. The access token is used for
// that one read and then dropped; it is never stored.

const TOKEN_URL = "https://github.com/login/oauth/access_token";
const USER_URL = "https://api.github.com/user";
export const GITHUB_AUTHORIZE_URL = "https://github.com/login/oauth/authorize";
const TIMEOUT_MS = 10_000;

/** Sign-in could not be completed with GitHub. The message is fixed text. */
export class GitHubError extends Error {
  override readonly name = "GitHubError";
}

export interface GitHubCredentials {
  readonly clientId: string;
  readonly clientSecret: string;
}

export interface CodeExchange {
  readonly code: string;
  readonly verifier: string;
  readonly redirectUri: string;
}

/** Base64url SHA-256 of a PKCE verifier. */
export async function s256(verifier: string): Promise<string> {
  const digest = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(verifier));
  return btoa(String.fromCharCode(...new Uint8Array(digest)))
    .replace(/\+/g, "-")
    .replace(/\//g, "_")
    .replace(/=+$/, "");
}

/** Where to send the browser to sign in with GitHub. No scope is requested: the account ID is public. */
export function githubAuthorizeUrl(options: {
  clientId: string;
  redirectUri: string;
  state: string;
  codeChallenge: string;
}): string {
  const url = new URL(GITHUB_AUTHORIZE_URL);
  url.searchParams.set("client_id", options.clientId);
  url.searchParams.set("redirect_uri", options.redirectUri);
  url.searchParams.set("state", options.state);
  url.searchParams.set("code_challenge", options.codeChallenge);
  url.searchParams.set("code_challenge_method", "S256");
  url.searchParams.set("allow_signup", "false");
  return url.href;
}

/**
 * Exchanges the code and returns the account's immutable numeric ID. The
 * login name is never read: it can change hands, the ID cannot.
 */
export async function fetchGitHubUserId(
  exchange: CodeExchange,
  credentials: GitHubCredentials,
  fetcher: typeof fetch,
): Promise<number> {
  let token: unknown;
  try {
    const response = await fetcher(TOKEN_URL, {
      method: "POST",
      headers: { accept: "application/json", "content-type": "application/x-www-form-urlencoded" },
      body: new URLSearchParams({
        client_id: credentials.clientId,
        client_secret: credentials.clientSecret,
        code: exchange.code,
        code_verifier: exchange.verifier,
        redirect_uri: exchange.redirectUri,
      }).toString(),
      signal: AbortSignal.timeout(TIMEOUT_MS),
    });
    if (!response.ok) {
      await response.body?.cancel();
      throw new GitHubError("GitHub did not accept the sign-in code.");
    }
    const payload: unknown = await response.json();
    token =
      typeof payload === "object" && payload !== null && "access_token" in payload
        ? payload.access_token
        : undefined;
  } catch (error) {
    if (error instanceof GitHubError) {
      throw error;
    }
    throw new GitHubError("GitHub could not be reached to complete sign-in.");
  }
  if (typeof token !== "string" || token === "") {
    throw new GitHubError("GitHub did not accept the sign-in code.");
  }

  let id: unknown;
  try {
    const response = await fetcher(USER_URL, {
      headers: {
        accept: "application/vnd.github+json",
        authorization: `Bearer ${token}`,
        "user-agent": "outside-view",
      },
      signal: AbortSignal.timeout(TIMEOUT_MS),
    });
    if (!response.ok) {
      await response.body?.cancel();
      throw new GitHubError("GitHub did not return the signed-in account.");
    }
    const payload: unknown = await response.json();
    id = typeof payload === "object" && payload !== null && "id" in payload ? payload.id : undefined;
  } catch (error) {
    if (error instanceof GitHubError) {
      throw error;
    }
    throw new GitHubError("GitHub could not be reached to complete sign-in.");
  }
  if (typeof id !== "number" || !Number.isSafeInteger(id) || id <= 0) {
    throw new GitHubError("GitHub did not return the signed-in account.");
  }
  return id;
}
