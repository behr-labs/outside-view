import { env } from "cloudflare:workers";
import { describe, expect, it } from "vitest";
import { clientKey, clientRecord } from "../scripts/lib/client-record.ts";
import { isAllowedUser } from "../src/auth.ts";
import {
  ALLOWED_ID,
  accessToken,
  authorizePath,
  CLIENT_REDIRECT,
  call,
  cookieHeader,
  createClient,
  decide,
  makeWorld,
  ORIGIN,
  OTHER_ID,
  openConsent,
  rpc,
  signIn,
  TEST_CLIENT,
} from "./helpers.ts";

describe("the allowlist check", () => {
  it("allows only a numeric ID that is on the list", () => {
    expect(isAllowedUser(ALLOWED_ID, [ALLOWED_ID])).toBe(true);
    expect(isAllowedUser(OTHER_ID, [ALLOWED_ID])).toBe(false);
  });

  it("refuses everyone when the list is empty", () => {
    expect(isAllowedUser(ALLOWED_ID, [])).toBe(false);
  });

  it("never accepts a login name or a look-alike value", () => {
    expect(isAllowedUser("4242", [ALLOWED_ID])).toBe(false);
    expect(isAllowedUser("someone", [ALLOWED_ID])).toBe(false);
    expect(isAllowedUser(undefined, [ALLOWED_ID])).toBe(false);
    expect(isAllowedUser(4242.5, [ALLOWED_ID])).toBe(false);
  });
});

describe("unauthenticated requests", () => {
  it.each([
    ["POST", "/mcp"],
    ["GET", "/mcp"],
    ["DELETE", "/mcp"],
    ["POST", "/mcp/extra"],
  ])("%s %s is rejected with 401", async (method, path) => {
    const response = await call(makeWorld(), path, { method });
    expect(response.status).toBe(401);
    expect(response.headers.get("www-authenticate")).toContain("Bearer");
  });

  it("rejects a made-up bearer token", async () => {
    const { response } = await rpc(makeWorld(), "not-a-real-token", "tools/list");
    expect(response.status).toBe(401);
  });

  it.each([
    ["GET", "/"],
    ["GET", "/admin"],
    ["POST", "/health"],
    ["GET", "/health/extra"],
    ["GET", "/callback-other"],
    ["PUT", "/authorize"],
  ])("%s %s is not served", async (method, path) => {
    const response = await call(makeWorld(), path, { method });
    expect(response.status).toBe(404);
  });

  it("serves the OAuth flow's own discovery endpoints", async () => {
    const world = makeWorld();
    const server = await call(world, "/.well-known/oauth-authorization-server");
    expect(server.status).toBe(200);
    const metadata = (await server.json()) as Record<string, unknown>;
    expect(metadata.authorization_endpoint).toBe(`${ORIGIN}/authorize`);
    expect(metadata.token_endpoint).toBe(`${ORIGIN}/token`);
    expect(metadata.code_challenge_methods_supported).toEqual(["S256"]);
    // RFC 9207: every authorization response names its issuer, and the metadata says so.
    expect(metadata.authorization_response_iss_parameter_supported).toBe(true);
    // Client ID metadata documents stay off: no client fetches another site's document here.
    expect(metadata.client_id_metadata_document_supported).not.toBe(true);

    const resource = await call(world, "/.well-known/oauth-protected-resource/mcp");
    expect(resource.status).toBe(200);
    expect(((await resource.json()) as Record<string, unknown>).resource).toBe(`${ORIGIN}/mcp`);
  });

  it("answers the callback without a sign-in in progress with an error page, not access", async () => {
    const response = await call(makeWorld(), "/callback?code=anything&state=made-up");
    expect(response.status).toBe(400);
    expect(response.headers.get("location")).toBeNull();
  });

  it("answers a malformed authorization request with an error page", async () => {
    const response = await call(makeWorld(), "/authorize?client_id=nobody");
    expect(response.status).toBe(400);
    expect(response.headers.get("location")).toBeNull();
  });

  it("shows an error page, not a redirect, for a bare link to a registered client's address", async () => {
    const world = makeWorld();
    const client = await createClient(world);
    const query = new URLSearchParams({ client_id: client.clientId, redirect_uri: CLIENT_REDIRECT });
    const response = await call(world, `/authorize?${query}`);
    expect(response.status).toBe(400);
    expect(response.headers.get("location")).toBeNull();
    expect(await response.text()).toContain("Start again from the app");
    expect(world.outbound).toHaveLength(0);
  });

  it.each([
    ["response_type", ""],
    ["code_challenge", ""],
    ["resource", `${ORIGIN}/elsewhere`],
  ])("shows an error page, not a redirect, for a registered client's bad %s", async (name, value) => {
    const world = makeWorld();
    const url = new URL(await authorizePath(await createClient(world)), ORIGIN);
    url.searchParams.set(name, value);
    const response = await call(world, `${url.pathname}${url.search}`);
    expect(response.status).toBe(400);
    expect(response.headers.get("location")).toBeNull();
    expect(world.outbound).toHaveLength(0);
  });
});

describe("the consent page", () => {
  it("cannot be framed or cached, and escapes what the client chose", async () => {
    const world = makeWorld();
    const consent = await openConsent(world, await createClient(world));
    expect(consent.page.status).toBe(200);
    expect(consent.page.headers.get("content-security-policy")).toContain("frame-ancestors 'none'");
    expect(consent.page.headers.get("x-frame-options")).toBe("DENY");
    expect(consent.page.headers.get("cache-control")).toBe("no-store");
    expect(consent.html).not.toContain("Test <Client>");
    expect(consent.html).toContain("Test &#60;Client&#62;");
    expect(consent.html).toContain("client.example");
  });

  it("names no publisher and gives each page its own token and cookie", async () => {
    const world = makeWorld();
    const client = await createClient(world);
    const first = await openConsent(world, client);
    const second = await openConsent(world, client);
    expect(first.token).toMatch(/^[A-Za-z0-9_-]{43}$/);
    expect(second.token).not.toBe(first.token);
    expect(second.cookies).not.toBe(first.cookies);
    const cookie = first.page.headers.getSetCookie();
    expect(cookie).toHaveLength(1);
    expect(cookie[0]).toMatch(
      /^__Host-ov-consent-[A-Za-z0-9_-]+=[A-Za-z0-9_-]+; Path=\/; Secure; HttpOnly; SameSite=Lax; Max-Age=600$/,
    );
    expect(cookie[0]).not.toContain(first.token);
  });

  it("is refused when posted with another page's token or cookie", async () => {
    const world = makeWorld();
    const client = await createClient(world);
    const first = await openConsent(world, client);
    const second = await openConsent(world, client);
    expect((await decide(world, { ...first, token: second.token }, "approve")).status).toBe(400);
    expect((await decide(world, { ...first, cookies: second.cookies }, "approve")).status).toBe(400);
    expect((await decide(world, { ...first, token: "" }, "approve")).status).toBe(400);
    expect(world.outbound).toHaveLength(0);
  });

  it("is refused when posted for another request than the one the page showed", async () => {
    const world = makeWorld();
    const client = await createClient(world);
    const consent = await openConsent(world, client);
    const other = new URL(consent.path, ORIGIN);
    other.searchParams.set("state", "another-state");
    const response = await decide(world, { ...consent, path: `${other.pathname}${other.search}` }, "approve");
    expect(response.status).toBe(400);
    expect(response.headers.get("location")).toBeNull();
    const toAnotherClient = await authorizePath(await createClient(world));
    expect((await decide(world, { ...consent, path: toAnotherClient }, "approve")).status).toBe(400);
  });

  it("is refused when posted from another site, or in a form that cannot be read", async () => {
    const world = makeWorld();
    const consent = await openConsent(world, await createClient(world));
    const body = new URLSearchParams({ token: consent.token, decision: "approve" }).toString();
    const fromElsewhere = await call(world, consent.path, {
      method: "POST",
      headers: {
        "content-type": "application/x-www-form-urlencoded",
        cookie: consent.cookies,
        origin: "https://elsewhere.example",
      },
      body,
    });
    expect(fromElsewhere.status).toBe(400);
    const crossSite = await call(world, consent.path, {
      method: "POST",
      headers: {
        "content-type": "application/x-www-form-urlencoded",
        cookie: consent.cookies,
        origin: "null",
        "sec-fetch-site": "cross-site",
      },
      body,
    });
    expect(crossSite.status).toBe(400);
    const unreadable = await call(world, consent.path, {
      method: "POST",
      headers: { "content-type": "application/json", cookie: consent.cookies, origin: ORIGIN },
      body: "{}",
    });
    expect(unreadable.status).toBe(400);
    expect(world.outbound).toHaveLength(0);
  });

  // Regression: nobody has signed in at this step, and the form used to be read whole, at any size.
  it("is refused unread when the form is larger than a consent form can be", async () => {
    const world = makeWorld();
    const consent = await openConsent(world, await createClient(world));
    const padded = new URLSearchParams({ token: consent.token, decision: "approve", pad: "x".repeat(5000) });
    const sized = await call(world, consent.path, {
      method: "POST",
      headers: {
        "content-type": "application/x-www-form-urlencoded",
        cookie: consent.cookies,
        origin: ORIGIN,
      },
      body: padded.toString(),
    });
    expect(sized.status).toBe(400);
    // The same, streamed with no Content-Length.
    const bytes = new TextEncoder().encode(padded.toString());
    const streamed = await call(world, consent.path, {
      method: "POST",
      headers: {
        "content-type": "application/x-www-form-urlencoded",
        cookie: consent.cookies,
        origin: ORIGIN,
      },
      body: new ReadableStream({
        start(controller) {
          controller.enqueue(bytes);
          controller.close();
        },
      }),
      duplex: "half",
    } as RequestInit);
    expect(streamed.status).toBe(400);
    expect(world.outbound).toHaveLength(0);
  });

  // Regression: the OAuth library reads a token request's form whole, and nobody has signed in.
  // The audit's history lens found that the cap above did not reach /token.
  it("refuses a token request larger than one can be, before reading it whole", async () => {
    const world = makeWorld();
    const form = new URLSearchParams({ client_id: "made-up-client", pad: "x".repeat(10000) }).toString();
    const sized = await call(world, "/token", {
      method: "POST",
      headers: { "content-type": "application/x-www-form-urlencoded" },
      body: form,
    });
    expect(sized.status).toBe(413);
    expect(await sized.json()).toMatchObject({ error: "invalid_request" });
    // Streamed with no Content-Length: reading stops soon after the cap.
    let pulled = 0;
    const streamed = await call(world, "/token", {
      method: "POST",
      headers: { "content-type": "application/x-www-form-urlencoded" },
      body: new ReadableStream({
        pull(controller) {
          pulled += 1;
          if (pulled > 200) {
            controller.close();
            return;
          }
          controller.enqueue(new TextEncoder().encode(pulled === 1 ? "pad=" : "x".repeat(1024)));
        },
      }),
      duplex: "half",
    } as RequestInit);
    expect(streamed.status).toBe(413);
    expect(pulled).toBeLessThan(20);
    expect(world.outbound).toHaveLength(0);
  });

  it.each([
    [
      "the origin null, as a page that sends no referrer does",
      { origin: "null", "sec-fetch-site": "same-origin" },
    ],
    ["the origin null and nothing else", { origin: "null" }],
    ["no origin at all, as an older browser does", {}],
  ])("is accepted when posted with %s", async (_name, sent) => {
    const world = makeWorld();
    const consent = await openConsent(world, await createClient(world));
    const response = await call(world, consent.path, {
      method: "POST",
      headers: { "content-type": "application/x-www-form-urlencoded", cookie: consent.cookies, ...sent },
      body: new URLSearchParams({ token: consent.token, decision: "approve" }).toString(),
    });
    expect(response.status).toBe(302);
    expect(response.headers.get("location")).toContain("https://github.com/login/oauth/authorize");
  });

  it("refuses an authorization request too long to carry in a cookie", async () => {
    const world = makeWorld();
    const url = new URL(await authorizePath(await createClient(world)), ORIGIN);
    url.searchParams.set("state", "s".repeat(1200));
    const response = await call(world, `${url.pathname}${url.search}`);
    expect(response.status).toBe(400);
    expect(response.headers.getSetCookie()).toHaveLength(0);
  });

  it("is refused when posted without the browser's binding cookie", async () => {
    const world = makeWorld();
    const consent = await openConsent(world, await createClient(world));
    const response = await decide(world, { ...consent, cookies: "" }, "approve");
    expect(response.status).toBe(400);
    expect(world.outbound).toHaveLength(0);
  });

  it("sends the client an access_denied error when the user declines", async () => {
    const world = makeWorld();
    const consent = await openConsent(world, await createClient(world));
    const response = await decide(world, consent, "deny");
    expect(response.status).toBe(302);
    const location = new URL(response.headers.get("location") ?? "");
    expect(`${location.origin}${location.pathname}`).toBe(CLIENT_REDIRECT);
    expect(location.searchParams.get("error")).toBe("access_denied");
    expect(location.searchParams.get("code")).toBeNull();
    expect(location.searchParams.get("iss")).toBe(ORIGIN);
  });

  it("keeps the verifier it will show GitHub out of the redirect, in a cookie only this host reads", async () => {
    const world = makeWorld();
    const response = await decide(world, await openConsent(world, await createClient(world)), "approve");
    const cookies = response.headers.getSetCookie();
    const carried = cookies.find((cookie) => cookie.startsWith("__Host-ov-signin-")) ?? "";
    expect(carried).toMatch(/; Path=\/; Secure; HttpOnly; SameSite=Lax; Max-Age=600$/);
    const verifier = carried.slice(carried.indexOf("=") + 1, carried.indexOf("."));
    expect(verifier.length).toBeGreaterThanOrEqual(43);
    expect(response.headers.get("location")).not.toContain(verifier);
    expect(cookies.some((cookie) => /^__Host-ov-consent-[^=]+=; .*Max-Age=0/.test(cookie))).toBe(true);
  });

  it("sends the browser to GitHub only after approval, asking for no scope", async () => {
    const world = makeWorld();
    const consent = await openConsent(world, await createClient(world));
    const response = await decide(world, consent, "approve");
    expect(response.status).toBe(302);
    const location = new URL(response.headers.get("location") ?? "");
    expect(`${location.origin}${location.pathname}`).toBe("https://github.com/login/oauth/authorize");
    expect(location.searchParams.get("client_id")).toBe("test-github-client");
    expect(location.searchParams.get("redirect_uri")).toBe(`${ORIGIN}/callback`);
    expect(location.searchParams.get("code_challenge_method")).toBe("S256");
    expect(location.searchParams.has("scope")).toBe(false);
    expect(location.href).not.toContain("test-github-secret");
  });
});

describe("sign-in", () => {
  it("lets an allowlisted GitHub ID through and returns a code to the client", async () => {
    const world = makeWorld();
    const response = await signIn(world, await createClient(world));
    expect(response.status).toBe(302);
    const location = new URL(response.headers.get("location") ?? "");
    expect(`${location.origin}${location.pathname}`).toBe(CLIENT_REDIRECT);
    expect(location.searchParams.get("state")).toBe("client-state");
    expect(location.searchParams.get("code")).not.toBeNull();
    expect(location.searchParams.get("iss")).toBe(ORIGIN);
  });

  it("uses PKCE with GitHub and keeps the client secret out of every URL", async () => {
    const world = makeWorld();
    await signIn(world, await createClient(world));
    const exchange = world.outbound.find((request) => request.url.includes("/login/oauth/access_token"));
    expect(exchange?.method).toBe("POST");
    expect(exchange?.body).toContain("code_verifier=");
    expect(exchange?.body).toContain("client_secret=test-github-secret");
    for (const request of world.outbound) {
      expect(request.url).not.toContain("test-github-secret");
      expect(request.url).not.toContain("test-github-token");
    }
  });

  it("refuses a GitHub ID that is not on the allowlist", async () => {
    const world = makeWorld();
    world.githubId = OTHER_ID;
    const response = await signIn(world, await createClient(world));
    expect(response.status).toBe(403);
    expect(response.headers.get("location")).toBeNull();
    expect(await response.text()).toContain("not on this server");
  });

  it("refuses everyone when the allowlist is empty, before any redirect", async () => {
    for (const config of [{}, { allowed_github_ids: [] }]) {
      const world = makeWorld(config);
      const response = await call(world, await authorizePath(await createClient(world)));
      expect(response.status).toBe(403);
      expect(await response.text()).toContain("allowlist is empty");
      expect(world.outbound).toHaveLength(0);
    }
  });

  it("does not complete when GitHub rejects the code", async () => {
    const world = makeWorld();
    const original = world.fetch;
    world.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
      if (String(input).includes("/login/oauth/access_token")) {
        return Response.json({ error: "bad_verification_code" });
      }
      return original(input, init);
    }) as typeof fetch;
    const response = await signIn(world, await createClient(world));
    expect(response.status).toBe(502);
    expect(response.headers.get("location")).toBeNull();
  });

  it("clears the sign-in cookie once the callback has been answered", async () => {
    const world = makeWorld();
    const response = await signIn(world, await createClient(world));
    expect(response.status).toBe(302);
    const cleared = response.headers.getSetCookie();
    expect(cleared).toHaveLength(1);
    expect(cleared[0]).toMatch(/^__Host-ov-signin-[A-Za-z0-9_-]+=; .*Max-Age=0/);
  });

  it("refuses a callback in a browser that did not start the sign-in", async () => {
    const world = makeWorld();
    const consent = await openConsent(world, await createClient(world));
    const toGitHub = await decide(world, consent, "approve");
    const state = new URL(toGitHub.headers.get("location") ?? "").searchParams.get("state") ?? "";
    const path = `/callback?code=test-github-code&state=${encodeURIComponent(state)}`;
    expect((await call(world, path)).status).toBe(400);
    // Another sign-in's cookie does not fit this state.
    const other = await decide(world, await openConsent(world, await createClient(world)), "approve");
    const response = await call(world, path, { headers: { cookie: cookieHeader([other]) } });
    expect(response.status).toBe(400);
    expect(world.outbound).toHaveLength(0);
  });

  it("validates the request a sign-in cookie carries: a made-up one cannot name another address or client", async () => {
    const world = makeWorld();
    const client = await createClient(world);
    const toGitHub = await decide(world, await openConsent(world, client), "approve");
    const state = new URL(toGitHub.headers.get("location") ?? "").searchParams.get("state") ?? "";
    const [name = "", value = ""] = cookieHeader([toGitHub]).split("=");
    const verifier = value.slice(0, value.indexOf("."));
    const path = `/callback?code=test-github-code&state=${encodeURIComponent(state)}`;
    const elsewhere = new URL(await authorizePath(client, "https://elsewhere.example/callback"), ORIGIN);
    const nobody = new URL(await authorizePath({ ...client, clientId: "nobody-registered-this" }), ORIGIN);
    for (const carried of [
      `${verifier}.${encodeURIComponent(elsewhere.search)}`,
      `${verifier}.${encodeURIComponent(nobody.search)}`,
      `${verifier}.%E0%A4%A`,
      verifier,
      "",
    ]) {
      const response = await call(world, path, { headers: { cookie: `${name}=${carried}` } });
      expect(response.status).toBe(400);
      expect(response.headers.get("location")).toBeNull();
    }
    expect(world.outbound).toHaveLength(0);
  });

  it("tells the client access_denied when the user declines at GitHub", async () => {
    const world = makeWorld();
    const toGitHub = await decide(world, await openConsent(world, await createClient(world)), "approve");
    const state = new URL(toGitHub.headers.get("location") ?? "").searchParams.get("state") ?? "";
    const response = await call(world, `/callback?error=access_denied&state=${encodeURIComponent(state)}`, {
      headers: { cookie: cookieHeader([toGitHub]) },
    });
    expect(response.status).toBe(302);
    const location = new URL(response.headers.get("location") ?? "");
    expect(`${location.origin}${location.pathname}`).toBe(CLIENT_REDIRECT);
    expect(location.searchParams.get("error")).toBe("access_denied");
    expect(location.searchParams.get("state")).toBe("client-state");
    expect(location.searchParams.get("iss")).toBe(ORIGIN);
    expect(world.outbound).toHaveLength(0);
  });
});

/** Every key in the sign-in store. */
async function storedKeys(): Promise<string[]> {
  return (await env.OAUTH_KV.list()).keys.map((key) => key.name).sort();
}

describe("a caller who has not signed in", () => {
  it("cannot register a client: there is no registration endpoint", async () => {
    const world = makeWorld();
    const before = await storedKeys();
    const response = await call(world, "/register", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ redirect_uris: [CLIENT_REDIRECT], token_endpoint_auth_method: "none" }),
    });
    expect(response.status).toBe(404);
    expect(await storedKeys()).toEqual(before);
    const server = await call(world, "/.well-known/oauth-authorization-server");
    const metadata = (await server.json()) as Record<string, unknown>;
    expect(metadata.registration_endpoint).toBeUndefined();
    expect(metadata.client_id_metadata_document_supported).not.toBe(true);
  });

  it("stores nothing by opening, approving or declining the consent page", async () => {
    const world = makeWorld();
    const client = await createClient(world);
    const before = await storedKeys();
    for (let round = 0; round < 3; round += 1) {
      expect((await decide(world, await openConsent(world, client), "approve")).status).toBe(302);
      expect((await decide(world, await openConsent(world, client), "deny")).status).toBe(302);
    }
    expect(await storedKeys()).toEqual(before);
  });

  it("stores nothing by signing in with an account that is not on the allowlist", async () => {
    const world = makeWorld();
    world.githubId = OTHER_ID;
    const client = await createClient(world);
    const before = await storedKeys();
    expect((await signIn(world, client)).status).toBe(403);
    expect(await storedKeys()).toEqual(before);
  });

  it("stores something only once an allowlisted account has signed in", async () => {
    const world = makeWorld();
    const client = await createClient(world);
    const before = await storedKeys();
    expect((await signIn(world, client)).status).toBe(302);
    const added = (await storedKeys()).filter((key) => !before.includes(key));
    expect(added).toHaveLength(1);
    expect(added[0]).toMatch(new RegExp(`^grant:${ALLOWED_ID}:`));
  });

  it("cannot make the server rewrite a client record with a revocation request", async () => {
    const world = makeWorld();
    // A record as an earlier version's registration endpoint stored it: with an expiry, and past
    // half of its life, which is when the library would renew it.
    const now = Math.floor(Date.now() / 1000);
    const record = {
      ...clientRecord("left-by-registration-01", TEST_CLIENT, now - 80 * 24 * 60 * 60),
      registrationExpiresAt: now + 10 * 24 * 60 * 60,
    };
    const key = clientKey(record.clientId);
    await env.OAUTH_KV.put(key, JSON.stringify(record), { expiration: record.registrationExpiresAt });
    const response = await call(world, "/token", {
      method: "POST",
      headers: { "content-type": "application/x-www-form-urlencoded" },
      body: new URLSearchParams({ client_id: record.clientId, token: "made-up-token" }).toString(),
    });
    expect(response.status).toBe(200);
    expect(await env.OAUTH_KV.get(key, "json")).toEqual(record);
    const listed = (await env.OAUTH_KV.list({ prefix: key })).keys[0];
    expect(listed?.expiration).toBe(record.registrationExpiresAt);
  });
});

describe("an authenticated session", () => {
  it("reaches the MCP endpoint", async () => {
    const world = makeWorld();
    const { response, message } = await rpc(world, await accessToken(world), "tools/list");
    expect(response.status).toBe(200);
    expect(message?.result).toBeDefined();
  });

  it("is cut off at once when its ID is removed from the allowlist", async () => {
    const world = makeWorld();
    const token = await accessToken(world);
    world.env = { ...world.env, USER_CONFIG: JSON.stringify({ allowed_github_ids: [OTHER_ID] }) };
    const { response } = await rpc(world, token, "tools/list");
    expect(response.status).toBe(403);
  });
});

describe("an account taken off the allowlist", () => {
  const FORM = { "content-type": "application/x-www-form-urlencoded" };

  /** Signs in and returns the client with the refresh token it was given. */
  async function session(world: ReturnType<typeof makeWorld>) {
    const client = await createClient(world);
    const back = await signIn(world, client);
    const code = new URL(back.headers.get("location") ?? "").searchParams.get("code") ?? "";
    const response = await call(world, "/token", {
      method: "POST",
      headers: FORM,
      body: new URLSearchParams({
        grant_type: "authorization_code",
        code,
        redirect_uri: CLIENT_REDIRECT,
        client_id: client.clientId,
        code_verifier: client.verifier,
        resource: `${ORIGIN}/mcp`,
      }).toString(),
    });
    const body = (await response.json()) as { refresh_token?: string };
    return { client, code, refreshToken: body.refresh_token ?? "" };
  }

  function refresh(world: ReturnType<typeof makeWorld>, clientId: string, refreshToken: string) {
    return call(world, "/token", {
      method: "POST",
      headers: FORM,
      body: new URLSearchParams({
        grant_type: "refresh_token",
        refresh_token: refreshToken,
        client_id: clientId,
      }).toString(),
    });
  }

  it("can still renew its session while it is on the list", async () => {
    const world = makeWorld();
    const { client, refreshToken } = await session(world);
    expect(refreshToken).not.toBe("");
    const response = await refresh(world, client.clientId, refreshToken);
    expect(response.status).toBe(200);
    const body = (await response.json()) as { access_token?: string };
    expect((await rpc(world, body.access_token, "tools/list")).response.status).toBe(200);
  });

  it("cannot renew its session, and the stored session is deleted", async () => {
    const world = makeWorld();
    const before = await storedKeys();
    const { client, refreshToken } = await session(world);
    expect((await storedKeys()).length).toBeGreaterThan(before.length);
    world.env = { ...world.env, USER_CONFIG: JSON.stringify({ allowed_github_ids: [OTHER_ID] }) };

    const refused = await refresh(world, client.clientId, refreshToken);
    expect(refused.status).toBe(400);
    expect(((await refused.json()) as { error: string }).error).toBe("invalid_grant");
    // Nothing of this session is left: neither its grant nor its tokens.
    expect((await storedKeys()).filter((key) => key !== `client:${client.clientId}`)).toEqual(before);

    // Back on the list, the old refresh token is still worth nothing: sign in again.
    world.env = { ...world.env, USER_CONFIG: JSON.stringify({ allowed_github_ids: [ALLOWED_ID] }) };
    expect((await refresh(world, client.clientId, refreshToken)).status).toBe(400);
  });

  it("cannot exchange a code it was given just before it was removed", async () => {
    const world = makeWorld();
    const before = await storedKeys();
    const client = await createClient(world);
    const back = await signIn(world, client);
    const code = new URL(back.headers.get("location") ?? "").searchParams.get("code") ?? "";
    world.env = { ...world.env, USER_CONFIG: JSON.stringify({ allowed_github_ids: [] }) };
    const response = await call(world, "/token", {
      method: "POST",
      headers: FORM,
      body: new URLSearchParams({
        grant_type: "authorization_code",
        code,
        redirect_uri: CLIENT_REDIRECT,
        client_id: client.clientId,
        code_verifier: client.verifier,
        resource: `${ORIGIN}/mcp`,
      }).toString(),
    });
    expect(response.status).toBe(400);
    expect(((await response.json()) as { error: string }).error).toBe("invalid_grant");
    expect((await storedKeys()).filter((key) => key !== `client:${client.clientId}`)).toEqual(before);
  });
});

describe("a broken configuration", () => {
  it.each([
    ["GET", "/authorize"],
    ["POST", "/mcp"],
    ["POST", "/register"],
    ["POST", "/token"],
    ["GET", "/"],
  ])("fails closed on %s %s", async (method, path) => {
    const response = await call(makeWorld('{"allow_everyone": true}'), path, { method });
    expect(response.status).toBe(500);
    const body = (await response.json()) as { error: string; message: string };
    expect(body.error).toBe("server_misconfigured");
    expect(body.message).toContain("USER_CONFIG");
  });
});
