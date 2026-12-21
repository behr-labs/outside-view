// The GitHub side of the reviewer: signing in as the App, and the few REST
// calls it makes. Every request goes to api.github.com with a token scoped to
// one installation. Nothing here logs, and no error carries a response body.

const API = "https://api.github.com";
const USER_AGENT = "pr-review";

/** A failed GitHub call. The message is fixed text: never a response body. */
export class GitHubError extends Error {
  override readonly name = "GitHubError";
  readonly status: number;
  constructor(what: string, status: number) {
    super(`GitHub refused ${what} (HTTP ${status}).`);
    this.status = status;
  }
}

function base64url(bytes: Uint8Array | string): string {
  const raw = typeof bytes === "string" ? new TextEncoder().encode(bytes) : bytes;
  let binary = "";
  for (const byte of raw) {
    binary += String.fromCharCode(byte);
  }
  return btoa(binary).replaceAll("+", "-").replaceAll("/", "_").replace(/=+$/, "");
}

function derLength(length: number): number[] {
  if (length < 0x80) {
    return [length];
  }
  const out: number[] = [];
  for (let rest = length; rest > 0; rest >>= 8) {
    out.unshift(rest & 0xff);
  }
  return [0x80 | out.length, ...out];
}

function der(tag: number, content: Uint8Array): Uint8Array {
  const head = [tag, ...derLength(content.length)];
  const out = new Uint8Array(head.length + content.length);
  out.set(head, 0);
  out.set(content, head.length);
  return out;
}

function concat(...parts: Uint8Array[]): Uint8Array {
  const out = new Uint8Array(parts.reduce((sum, part) => sum + part.length, 0));
  let offset = 0;
  for (const part of parts) {
    out.set(part, offset);
    offset += part.length;
  }
  return out;
}

/** The algorithm identifier of an RSA key, DER: SEQUENCE { OID 1.2.840.113549.1.1.1, NULL }. */
const RSA_ALGORITHM = new Uint8Array([
  0x30, 0x0d, 0x06, 0x09, 0x2a, 0x86, 0x48, 0x86, 0xf7, 0x0d, 0x01, 0x01, 0x01, 0x05, 0x00,
]);

/** Wraps an RSA key in PKCS#1 form (what GitHub hands out) as PKCS#8, which WebCrypto imports. */
export function pkcs1ToPkcs8(pkcs1: Uint8Array): Uint8Array {
  const version = new Uint8Array([0x02, 0x01, 0x00]);
  return der(0x30, concat(version, RSA_ALGORITHM, der(0x04, pkcs1)));
}

function pemBody(pem: string): Uint8Array {
  const body = pem
    .replace(/-----BEGIN [A-Z ]+-----/, "")
    .replace(/-----END [A-Z ]+-----/, "")
    .replace(/\s+/g, "");
  const binary = atob(body);
  return Uint8Array.from(binary, (char) => char.charCodeAt(0));
}

/** Imports the App's private key for signing. Accepts PKCS#1 ("RSA PRIVATE KEY") and PKCS#8 ("PRIVATE KEY"). */
export async function importAppKey(pem: string): Promise<CryptoKey> {
  const bytes = pemBody(pem);
  const pkcs8 = pem.includes("BEGIN RSA PRIVATE KEY") ? pkcs1ToPkcs8(bytes) : bytes;
  return crypto.subtle.importKey("pkcs8", pkcs8, { name: "RSASSA-PKCS1-v1_5", hash: "SHA-256" }, false, [
    "sign",
  ]);
}

/** A JSON Web Token that proves the App's identity for ten minutes at most. */
export async function appJwt(appId: string, key: CryptoKey, nowSeconds: number): Promise<string> {
  const header = base64url(JSON.stringify({ alg: "RS256", typ: "JWT" }));
  // Backdated a minute against clock drift; GitHub refuses more than ten minutes ahead.
  const payload = base64url(JSON.stringify({ iat: nowSeconds - 60, exp: nowSeconds + 540, iss: appId }));
  const signature = await crypto.subtle.sign(
    "RSASSA-PKCS1-v1_5",
    key,
    new TextEncoder().encode(`${header}.${payload}`),
  );
  return `${header}.${payload}.${base64url(new Uint8Array(signature))}`;
}

export interface GitHubDeps {
  readonly fetch: typeof fetch;
}

async function call(
  deps: GitHubDeps,
  what: string,
  path: string,
  token: string,
  init: { method?: string; body?: unknown } = {},
): Promise<unknown> {
  const response = await deps.fetch(`${API}${path}`, {
    method: init.method ?? "GET",
    headers: {
      authorization: `Bearer ${token}`,
      accept: "application/vnd.github+json",
      "x-github-api-version": "2022-11-28",
      "user-agent": USER_AGENT,
      ...(init.body === undefined ? {} : { "content-type": "application/json" }),
    },
    ...(init.body === undefined ? {} : { body: JSON.stringify(init.body) }),
  });
  if (!response.ok) {
    await response.body?.cancel();
    throw new GitHubError(what, response.status);
  }
  return response.status === 204 ? null : response.json();
}

/** A token for one installation, limited to the permissions this App needs. */
export async function installationToken(
  deps: GitHubDeps,
  jwt: string,
  installationId: number,
): Promise<string> {
  const reply = (await call(
    deps,
    "the installation token",
    `/app/installations/${installationId}/access_tokens`,
    jwt,
    {
      method: "POST",
      body: { permissions: { checks: "write", contents: "read", pull_requests: "read" } },
    },
  )) as { token?: unknown };
  if (typeof reply.token !== "string") {
    throw new GitHubError("the installation token", 200);
  }
  return reply.token;
}

export interface PullRequestState {
  readonly headSha: string;
  readonly state: string;
  /** The branch the pull request merges into. */
  readonly baseRef: string;
  /** The repository's default branch: the only base this reviewer reviews against. */
  readonly defaultBranch: string;
}

export async function pullRequest(
  deps: GitHubDeps,
  token: string,
  repo: string,
  number: number,
): Promise<PullRequestState> {
  const reply = (await call(deps, "the pull request", `/repos/${repo}/pulls/${number}`, token)) as {
    head?: { sha?: unknown };
    base?: { ref?: unknown; repo?: { default_branch?: unknown } };
    state?: unknown;
  };
  const headSha = reply.head?.sha;
  const baseRef = reply.base?.ref;
  const defaultBranch = reply.base?.repo?.default_branch;
  if (
    typeof headSha !== "string" ||
    typeof reply.state !== "string" ||
    typeof baseRef !== "string" ||
    typeof defaultBranch !== "string"
  ) {
    throw new GitHubError("the pull request", 200);
  }
  return { headSha, state: reply.state, baseRef, defaultBranch };
}

export interface ChangedFile {
  readonly filename: string;
  readonly status: string;
  /** The unified diff of the file, or null where GitHub gives none (binary, or too large). */
  readonly patch: string | null;
}

/** Files one review takes at most. GitHub's compare lists 300; at that count the list may be cut short. */
export const MAX_FILES = 299;

/**
 * The files changed between the default branch and one commit, pinned to that
 * commit: what a squash merge of it would bring in. Not the pull request's
 * file list, which follows whatever its head is when asked. Returns null when
 * there are more files than one review takes.
 */
export async function changedFiles(
  deps: GitHubDeps,
  token: string,
  repo: string,
  defaultBranch: string,
  headSha: string,
): Promise<ChangedFile[] | null> {
  const reply = (await call(
    deps,
    "the changed files",
    `/repos/${repo}/compare/${encodeURIComponent(defaultBranch)}...${headSha}?per_page=1`,
    token,
  )) as { files?: unknown };
  if (!Array.isArray(reply.files)) {
    throw new GitHubError("the changed files", 200);
  }
  if (reply.files.length > MAX_FILES) {
    return null;
  }
  return reply.files.map((item) => {
    const file = item as { filename?: unknown; status?: unknown; patch?: unknown };
    if (typeof file.filename !== "string" || typeof file.status !== "string") {
      throw new GitHubError("the changed files", 200);
    }
    return {
      filename: file.filename,
      status: file.status,
      patch: typeof file.patch === "string" ? file.patch : null,
    };
  });
}

export interface CheckOutput {
  readonly title: string;
  readonly summary: string;
}

/** The name of the check this App posts. A ruleset requires it, from this App only. */
export const CHECK_NAME = "independent-review";

export async function startCheck(
  deps: GitHubDeps,
  token: string,
  repo: string,
  headSha: string,
): Promise<number> {
  const reply = (await call(deps, "the check run", `/repos/${repo}/check-runs`, token, {
    method: "POST",
    body: { name: CHECK_NAME, head_sha: headSha, status: "in_progress" },
  })) as { id?: unknown };
  if (typeof reply.id !== "number") {
    throw new GitHubError("the check run", 200);
  }
  return reply.id;
}

export async function finishCheck(
  deps: GitHubDeps,
  token: string,
  repo: string,
  checkId: number,
  conclusion: "success" | "failure",
  output: CheckOutput,
): Promise<void> {
  await call(deps, "the check result", `/repos/${repo}/check-runs/${checkId}`, token, {
    method: "PATCH",
    body: { status: "completed", conclusion, output },
  });
}
