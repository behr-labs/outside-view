// Webhook intake: proving a delivery came from GitHub, and turning the few
// events that matter into a review request. Everything else is ignored.
//
// No one signs in here: GitHub signs each delivery with the App's webhook
// secret, and a delivery whose signature does not check out is refused before
// its body is parsed. Nothing is stored for a refused delivery.

import { CHECK_NAME } from "./github.ts";

/** The largest webhook body read. A pull-request event is far smaller. */
export const MAX_BODY_BYTES = 1_000_000;

function hexToBytes(hex: string): Uint8Array | null {
  if (!/^[0-9a-f]{64}$/.test(hex)) {
    return null;
  }
  const out = new Uint8Array(32);
  for (let i = 0; i < 32; i += 1) {
    out[i] = Number.parseInt(hex.slice(i * 2, i * 2 + 2), 16);
  }
  return out;
}

/**
 * Checks the `X-Hub-Signature-256` header against the raw body. WebCrypto's
 * verify compares in constant time. An empty secret refuses everything.
 */
export async function signatureValid(
  secret: string,
  body: Uint8Array,
  header: string | null,
): Promise<boolean> {
  if (secret === "" || header === null || !header.startsWith("sha256=")) {
    return false;
  }
  const signature = hexToBytes(header.slice("sha256=".length));
  if (signature === null) {
    return false;
  }
  const key = await crypto.subtle.importKey(
    "raw",
    new TextEncoder().encode(secret),
    { name: "HMAC", hash: "SHA-256" },
    false,
    ["verify"],
  );
  return crypto.subtle.verify("HMAC", key, signature, body);
}

export interface ReviewRequest {
  readonly repo: string;
  readonly number: number;
  readonly headSha: string;
  readonly installationId: number;
}

const REPO = /^[A-Za-z0-9_.-]{1,100}\/[A-Za-z0-9_.-]{1,100}$/;
const SHA = /^[0-9a-f]{40}$/;
const PR_ACTIONS = new Set(["opened", "synchronize", "reopened", "ready_for_review"]);

/** The allowlisted account IDs. Anything malformed is left out, so a bad value refuses everyone. */
export function allowedAccounts(raw: string): ReadonlySet<number> {
  const ids = new Set<number>();
  for (const part of raw.split(",")) {
    const trimmed = part.trim();
    if (/^[1-9][0-9]{0,15}$/.test(trimmed)) {
      ids.add(Number(trimmed));
    }
  }
  return ids;
}

function positiveInt(value: unknown): number | null {
  return typeof value === "number" && Number.isSafeInteger(value) && value > 0 ? value : null;
}

/**
 * The review a delivery asks for, or null when it asks for none: another
 * event or action, a repository outside the allowlist, or a malformed payload.
 */
export function reviewRequestOf(
  event: string | null,
  payload: unknown,
  allowed: ReadonlySet<number>,
  appId: string,
): ReviewRequest | null {
  if (typeof payload !== "object" || payload === null) {
    return null;
  }
  const body = payload as {
    action?: unknown;
    repository?: { full_name?: unknown; owner?: { id?: unknown } };
    installation?: { id?: unknown };
    pull_request?: { number?: unknown; head?: { sha?: unknown } };
    /** On an "edited" action: what changed. A new base means a new review. */
    changes?: { base?: unknown };
    check_run?: {
      name?: unknown;
      head_sha?: unknown;
      app?: { id?: unknown };
      pull_requests?: { number?: unknown }[];
    };
  };
  const repo = body.repository?.full_name;
  const owner = positiveInt(body.repository?.owner?.id);
  const installationId = positiveInt(body.installation?.id);
  if (typeof repo !== "string" || !REPO.test(repo) || owner === null || installationId === null) {
    return null;
  }
  if (!allowed.has(owner)) {
    return null;
  }
  let number: number | null = null;
  let headSha: unknown;
  const retargeted = body.action === "edited" && body.changes?.base !== undefined;
  if (
    event === "pull_request" &&
    typeof body.action === "string" &&
    (PR_ACTIONS.has(body.action) || retargeted)
  ) {
    number = positiveInt(body.pull_request?.number);
    headSha = body.pull_request?.head?.sha;
  } else if (
    event === "check_run" &&
    body.action === "rerequested" &&
    body.check_run?.name === CHECK_NAME &&
    String(body.check_run.app?.id) === appId
  ) {
    // "Re-run" pressed on this App's check. The pull request comes from the check.
    number = positiveInt(body.check_run.pull_requests?.[0]?.number);
    headSha = body.check_run.head_sha;
  }
  if (number === null || typeof headSha !== "string" || !SHA.test(headSha)) {
    return null;
  }
  return { repo, number, headSha, installationId };
}
