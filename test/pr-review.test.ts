import { describe, expect, it } from "vitest";
import type { PrReviewEnv } from "../src/pr-review/env.ts";
import { appJwt, CHECK_NAME, importAppKey, pkcs1ToPkcs8 } from "../src/pr-review/github.ts";
import { handle } from "../src/pr-review/index.ts";
import { prReviewRuntime, runReview } from "../src/pr-review/job.ts";
import { conclude, diffText, MAX_DIFF_CHARS, plain, reviewModels } from "../src/pr-review/review.ts";
import { allowedAccounts, reviewRequestOf, signatureValid } from "../src/pr-review/webhook.ts";

// Invented repositories, accounts, keys and code throughout. Nothing here touches the network.
const CLAUDE = "anthropic/test-reviewer";
const GEMINI = "google/test-reviewer";
const OWNER_ID = 4242;
const APP_ID = "777";
const REPO = "example-owner/example-repo";
const SHA = "a".repeat(40);
const NEWER_SHA = "b".repeat(40);
const SECRET = "invented-webhook-secret";
const DIFF_MARKER = "INVENTED-DIFF-LINE";
const PR_TITLE = "INVENTED-PR-TITLE";

function toBase64(bytes: Uint8Array): string {
  let binary = "";
  for (const byte of bytes) {
    binary += String.fromCharCode(byte);
  }
  return btoa(binary);
}

/** Reads one DER element's header: tag, content start, content length. */
function derAt(bytes: Uint8Array, at: number): { start: number; length: number } {
  const first = bytes[at + 1] ?? 0;
  if (first < 0x80) {
    return { start: at + 2, length: first };
  }
  const count = first & 0x7f;
  let length = 0;
  for (let i = 0; i < count; i += 1) {
    length = (length << 8) | (bytes[at + 2 + i] ?? 0);
  }
  return { start: at + 2 + count, length };
}

/** The PKCS#1 key inside a PKCS#8 one: what GitHub hands out. */
function pkcs8ToPkcs1(pkcs8: Uint8Array): Uint8Array {
  const outer = derAt(pkcs8, 0);
  const version = derAt(pkcs8, outer.start);
  const algorithm = derAt(pkcs8, version.start + version.length);
  const octets = derAt(pkcs8, algorithm.start + algorithm.length);
  return pkcs8.slice(octets.start, octets.start + octets.length);
}

async function rsaPair(): Promise<CryptoKeyPair> {
  return (await crypto.subtle.generateKey(
    {
      name: "RSASSA-PKCS1-v1_5",
      modulusLength: 2048,
      publicExponent: new Uint8Array([1, 0, 1]),
      hash: "SHA-256",
    },
    true,
    ["sign", "verify"],
  )) as CryptoKeyPair;
}

async function pkcs1Pem(pair: CryptoKeyPair): Promise<string> {
  const pkcs8 = new Uint8Array((await crypto.subtle.exportKey("pkcs8", pair.privateKey)) as ArrayBuffer);
  const body = toBase64(pkcs8ToPkcs1(pkcs8)).replace(/(.{64})/g, "$1\n");
  return `-----BEGIN RSA PRIVATE KEY-----\n${body}\n-----END RSA PRIVATE KEY-----\n`;
}

async function sign(body: string, secret = SECRET): Promise<string> {
  const key = await crypto.subtle.importKey(
    "raw",
    new TextEncoder().encode(secret),
    { name: "HMAC", hash: "SHA-256" },
    false,
    ["sign"],
  );
  const mac = new Uint8Array(await crypto.subtle.sign("HMAC", key, new TextEncoder().encode(body)));
  return `sha256=${[...mac].map((b) => b.toString(16).padStart(2, "0")).join("")}`;
}

function prEvent(overrides: { action?: string; owner?: number; sha?: string } = {}) {
  return {
    action: overrides.action ?? "opened",
    repository: { full_name: REPO, owner: { id: overrides.owner ?? OWNER_ID } },
    installation: { id: 99 },
    pull_request: { number: 5, title: PR_TITLE, head: { sha: overrides.sha ?? SHA } },
  };
}

describe("the App's key and token", () => {
  it("wraps GitHub's PKCS#1 key as PKCS#8 and signs a JWT that verifies", async () => {
    const pair = await rsaPair();
    const pkcs8 = new Uint8Array((await crypto.subtle.exportKey("pkcs8", pair.privateKey)) as ArrayBuffer);
    expect(pkcs1ToPkcs8(pkcs8ToPkcs1(pkcs8))).toEqual(pkcs8);

    const key = await importAppKey(await pkcs1Pem(pair));
    const jwt = await appJwt(APP_ID, key, 1_800_000_000);
    const [header, payload, signature] = jwt.split(".");
    const decode = (part: string) =>
      Uint8Array.from(atob(part.replaceAll("-", "+").replaceAll("_", "/")), (c) => c.charCodeAt(0));
    const claims = JSON.parse(new TextDecoder().decode(decode(payload ?? "")));
    expect(claims).toEqual({ iat: 1_800_000_000 - 60, exp: 1_800_000_000 + 540, iss: APP_ID });
    const valid = await crypto.subtle.verify(
      "RSASSA-PKCS1-v1_5",
      pair.publicKey,
      decode(signature ?? ""),
      new TextEncoder().encode(`${header}.${payload}`),
    );
    expect(valid).toBe(true);
  });
});

describe("webhook intake", () => {
  it("accepts only a delivery signed with the webhook secret", async () => {
    const body = JSON.stringify(prEvent());
    const bytes = new TextEncoder().encode(body);
    expect(await signatureValid(SECRET, bytes, await sign(body))).toBe(true);
    expect(await signatureValid(SECRET, bytes, await sign(body, "another-secret"))).toBe(false);
    expect(await signatureValid(SECRET, bytes, await sign(`${body} `))).toBe(false);
    expect(await signatureValid(SECRET, bytes, null)).toBe(false);
    expect(await signatureValid(SECRET, bytes, "sha256=zz")).toBe(false);
    expect(await signatureValid("", bytes, await sign(body))).toBe(false);
  });

  it("reads the allowlist strictly, so a bad value refuses everyone", () => {
    expect([...allowedAccounts(" 12, 34 ")]).toEqual([12, 34]);
    expect([...allowedAccounts("")]).toEqual([]);
    expect([...allowedAccounts("someone,-1,0,1.5")]).toEqual([]);
  });

  it("turns a new commit on a pull request into a review request, and nothing else", () => {
    const allowed = new Set([OWNER_ID]);
    expect(reviewRequestOf("pull_request", prEvent(), allowed, APP_ID)).toEqual({
      repo: REPO,
      number: 5,
      headSha: SHA,
      installationId: 99,
    });
    expect(
      reviewRequestOf("pull_request", prEvent({ action: "synchronize" }), allowed, APP_ID),
    ).not.toBeNull();
    expect(reviewRequestOf("pull_request", prEvent({ action: "closed" }), allowed, APP_ID)).toBeNull();
    expect(reviewRequestOf("pull_request", prEvent({ owner: 1 }), allowed, APP_ID)).toBeNull();
    expect(reviewRequestOf("pull_request", prEvent({ sha: "not-a-sha" }), allowed, APP_ID)).toBeNull();
    expect(reviewRequestOf("pull_request", prEvent(), new Set(), APP_ID)).toBeNull();
    expect(reviewRequestOf("push", prEvent(), allowed, APP_ID)).toBeNull();
    expect(
      reviewRequestOf(
        "pull_request",
        { ...prEvent(), repository: { full_name: "../../evil", owner: { id: OWNER_ID } } },
        allowed,
        APP_ID,
      ),
    ).toBeNull();
  });

  it("re-runs only this App's own check", () => {
    const allowed = new Set([OWNER_ID]);
    const rerun = (appId: number, name = CHECK_NAME) => ({
      action: "rerequested",
      repository: { full_name: REPO, owner: { id: OWNER_ID } },
      installation: { id: 99 },
      check_run: { name, head_sha: SHA, app: { id: appId }, pull_requests: [{ number: 5 }] },
    });
    expect(reviewRequestOf("check_run", rerun(777), allowed, APP_ID)?.number).toBe(5);
    expect(reviewRequestOf("check_run", rerun(1), allowed, APP_ID)).toBeNull();
    expect(reviewRequestOf("check_run", rerun(777, "check"), allowed, APP_ID)).toBeNull();
  });
});

describe("what the models see and how verdicts combine", () => {
  it("sends the diff alone, and refuses what cannot be read whole", () => {
    const ok = diffText([{ filename: "a.ts", status: "modified", patch: `+${DIFF_MARKER}` }]);
    expect("text" in ok && ok.text).toContain(DIFF_MARKER);
    expect(diffText([{ filename: "b.bin", status: "added", patch: null }])).toHaveProperty("refused");
    expect(diffText([{ filename: "c.ts", status: "removed", patch: null }])).toHaveProperty("text");
    expect(
      diffText([{ filename: "d.ts", status: "modified", patch: "x".repeat(MAX_DIFF_CHARS + 1) }]),
    ).toHaveProperty("refused");
    expect(diffText([])).toHaveProperty("refused");
  });

  it("insists on two models from two labs", () => {
    expect(reviewModels(`${CLAUDE}, ${GEMINI}`)).toEqual([CLAUDE, GEMINI]);
    expect(() => reviewModels(`${GEMINI},google/other`)).toThrow();
    expect(() => reviewModels(CLAUDE)).toThrow();
    expect(() => reviewModels(`${CLAUDE},${GEMINI},openai/third`)).toThrow();
  });

  it("passes only when both models pass", () => {
    const pass = { model: CLAUDE, provider: "Anthropic", verdict: "pass" as const, findings: [] };
    const block = { ...pass, model: GEMINI, verdict: "block" as const };
    const error = { ...pass, model: GEMINI, provider: null, verdict: "error" as const, errorCode: "timeout" };
    expect(conclude([pass, { ...pass, model: GEMINI }], "c").conclusion).toBe("success");
    expect(conclude([pass, block], "c").conclusion).toBe("failure");
    expect(conclude([pass, error], "c").conclusion).toBe("failure");
    expect(conclude([pass], "c").conclusion).toBe("failure");
  });

  it("shows model text without links, images, markup or mentions", () => {
    const shown = plain("![x](https://evil.example/p?d=1) <b>hi</b> @someone\n`code`");
    expect(shown).not.toMatch(/https?:|!\[|<|>|@|`|\n/);
  });
});

interface Call {
  url: string;
  method: string;
  body: unknown;
}

function env(privateKey: string): PrReviewEnv {
  return {
    OPENROUTER_API_KEY: "test-key-not-real",
    GITHUB_APP_ID: APP_ID,
    GITHUB_APP_PRIVATE_KEY: privateKey,
    GITHUB_WEBHOOK_SECRET: SECRET,
    ALLOWED_ACCOUNT_IDS: String(OWNER_ID),
    REVIEW_MODELS: `${CLAUDE},${GEMINI}`,
    COMMIT: "test",
    REVIEWS: undefined as unknown as PrReviewEnv["REVIEWS"],
  };
}

function fakeNetwork(
  options: { headSha?: string; baseRef?: string; verdicts?: Record<string, string> } = {},
): Call[] {
  const calls: Call[] = [];
  prReviewRuntime.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
    const url = String(input);
    const method = init?.method ?? "GET";
    const body = typeof init?.body === "string" ? JSON.parse(init.body) : undefined;
    calls.push({ url, method, body });
    if (url.endsWith("/access_tokens")) {
      return Response.json({ token: "invented-installation-token" });
    }
    if (url.endsWith(`/repos/${REPO}/pulls/5`)) {
      return Response.json({
        state: "open",
        title: PR_TITLE,
        head: { sha: options.headSha ?? SHA },
        base: { ref: options.baseRef ?? "main", repo: { default_branch: "main" } },
      });
    }
    if (url.includes(`/repos/${REPO}/compare/main...${SHA}`)) {
      return Response.json({
        files: [{ filename: "tool.py", status: "modified", patch: `+${DIFF_MARKER}` }],
      });
    }
    if (url.endsWith(`/repos/${REPO}/check-runs`)) {
      return Response.json({ id: 31 });
    }
    if (url.endsWith(`/repos/${REPO}/check-runs/31`)) {
      return Response.json({});
    }
    if (url.startsWith("https://openrouter.ai/")) {
      const model = (body as { model: string }).model;
      const verdict = options.verdicts?.[model] ?? "pass";
      return Response.json({
        model: `${model}-20260101`,
        provider: model.startsWith("anthropic/") ? "Anthropic" : "Google",
        choices: [
          {
            finish_reason: "stop",
            message: { content: JSON.stringify({ verdict, findings: [] }) },
          },
        ],
        usage: { prompt_tokens: 1, completion_tokens: 1 },
      });
    }
    return new Response(null, { status: 404 });
  }) as typeof fetch;
  return calls;
}

describe("a review end to end, with a fake GitHub and a fake model provider", () => {
  it("reviews blind and posts a passing check on the reviewed commit", async () => {
    const calls = fakeNetwork();
    const result = await runReview(
      { repo: REPO, number: 5, headSha: SHA, installationId: 99 },
      env(await pkcs1Pem(await rsaPair())),
    );
    expect(result).toBe("done");
    const modelCalls = calls.filter((c) => c.url.startsWith("https://openrouter.ai/"));
    expect(modelCalls.map((c) => (c.body as { model: string }).model).sort()).toEqual([CLAUDE, GEMINI]);
    for (const call of modelCalls) {
      const text = JSON.stringify(call.body);
      expect(text).toContain(DIFF_MARKER);
      expect(text).not.toContain(PR_TITLE);
    }
    const start = calls.find((c) => c.method === "POST" && c.url.endsWith("/check-runs"));
    expect(start?.body).toMatchObject({ name: CHECK_NAME, head_sha: SHA });
    const finish = calls.find((c) => c.method === "PATCH");
    expect(finish?.body).toMatchObject({ status: "completed", conclusion: "success" });
    expect(JSON.stringify(finish?.body)).not.toContain(DIFF_MARKER);
  });

  it("fails the check when either model blocks", async () => {
    const calls = fakeNetwork({ verdicts: { [GEMINI]: "block" } });
    await runReview(
      { repo: REPO, number: 5, headSha: SHA, installationId: 99 },
      env(await pkcs1Pem(await rsaPair())),
    );
    expect(calls.find((c) => c.method === "PATCH")?.body).toMatchObject({ conclusion: "failure" });
  });

  it("posts nothing for a commit that is no longer the head", async () => {
    const calls = fakeNetwork({ headSha: NEWER_SHA });
    const result = await runReview(
      { repo: REPO, number: 5, headSha: SHA, installationId: 99 },
      env(await pkcs1Pem(await rsaPair())),
    );
    expect(result).toBe("stale");
    expect(calls.some((c) => c.url.includes("/check-runs"))).toBe(false);
    expect(calls.some((c) => c.url.startsWith("https://openrouter.ai/"))).toBe(false);
  });
});

describe("what is reviewed against what", () => {
  it("reviews the pinned commit against the default branch, never the pull request's live file list", async () => {
    const calls = fakeNetwork();
    await runReview(
      { repo: REPO, number: 5, headSha: SHA, installationId: 99 },
      env(await pkcs1Pem(await rsaPair())),
    );
    expect(calls.some((c) => c.url.includes("/pulls/5/files"))).toBe(false);
    expect(calls.some((c) => c.url.includes(`/compare/main...${SHA}`))).toBe(true);
  });

  it("posts nothing for a pull request into another branch", async () => {
    const calls = fakeNetwork({ baseRef: "feature" });
    const result = await runReview(
      { repo: REPO, number: 5, headSha: SHA, installationId: 99 },
      env(await pkcs1Pem(await rsaPair())),
    );
    expect(result).toBe("stale");
    expect(calls.some((c) => c.url.includes("/check-runs"))).toBe(false);
  });

  it("reviews again when a pull request is retargeted", () => {
    const allowed = new Set([OWNER_ID]);
    const edited = { ...prEvent({ action: "edited" }), changes: { base: { ref: { from: "feature" } } } };
    expect(reviewRequestOf("pull_request", edited, allowed, APP_ID)).not.toBeNull();
    expect(reviewRequestOf("pull_request", prEvent({ action: "edited" }), allowed, APP_ID)).toBeNull();
  });
});

describe("the reviewer's routes", () => {
  it("refuses unsigned deliveries and unknown paths, and ignores events it does not review", async () => {
    const e = env("unused");
    const queued: unknown[] = [];
    const withQueue: PrReviewEnv = {
      ...e,
      REVIEWS: {
        idFromName: (name: string) => name,
        get: () => ({ review: async (request: unknown) => void queued.push(request) }),
      } as unknown as PrReviewEnv["REVIEWS"],
    };
    const post = async (body: string, event: string, signature?: string) =>
      handle(
        new Request("https://reviewer.example/webhook", {
          method: "POST",
          body,
          headers: { "x-github-event": event, "x-hub-signature-256": signature ?? (await sign(body)) },
        }),
        withQueue,
      );
    expect((await handle(new Request("https://reviewer.example/other"), e)).status).toBe(404);
    expect((await handle(new Request("https://reviewer.example/webhook"), e)).status).toBe(405);
    const body = JSON.stringify(prEvent());
    expect((await post(body, "pull_request", `sha256=${"0".repeat(64)}`)).status).toBe(401);
    expect(queued).toEqual([]);
    expect((await post(JSON.stringify(prEvent({ action: "closed" })), "pull_request")).status).toBe(204);
    expect((await post(body, "pull_request")).status).toBe(202);
    expect(queued).toEqual([{ repo: REPO, number: 5, headSha: SHA, installationId: 99 }]);
  });
});
