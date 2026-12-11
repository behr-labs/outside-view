// The clients that `just client` creates. Client IDs here are invented.

import { env } from "cloudflare:workers";
import { getOAuthApi } from "@cloudflare/workers-oauth-provider";
import { describe, expect, it } from "vitest";
import {
  CLIENT_PRESETS,
  clientKey,
  clientRecord,
  isClientId,
  isRecordOf,
} from "../scripts/lib/client-record.ts";
import { authorizePath, call, createClient, makeWorld, ORIGIN, signIn } from "./helpers.ts";

const NOW = 1_800_000_000;
const CLIENT_ID = "invented-client-0001";

describe("a client record", () => {
  it("has the shape the library's own createClient() stores for a public client", async () => {
    const handler = { fetch: () => new Response(null, { status: 404 }) };
    const oauth = getOAuthApi(
      {
        resourceMetadata: { resource: `${ORIGIN}/mcp` },
        apiRoute: "/mcp",
        apiHandler: handler,
        defaultHandler: handler,
        authorizeEndpoint: "/authorize",
        tokenEndpoint: "/token",
      },
      env,
    );
    const preset = CLIENT_PRESETS.claude;
    if (preset === undefined) {
      throw new Error("the claude preset is missing");
    }
    const made = await oauth.createClient({
      clientName: preset.clientName,
      redirectUris: [...preset.redirectUris],
      tokenEndpointAuthMethod: "none",
    });
    const stored = await env.OAUTH_KV.get<Record<string, unknown>>(clientKey(made.clientId), "json");
    const ours = clientRecord(CLIENT_ID, preset, NOW);
    expect({ ...stored, clientId: CLIENT_ID, registrationDate: NOW }).toEqual(ours);
    expect(Object.keys(ours).sort()).toEqual(Object.keys(stored ?? {}).sort());
  });

  it("has no secret and no expiry", () => {
    const preset = CLIENT_PRESETS.claude;
    if (preset === undefined) {
      throw new Error("the claude preset is missing");
    }
    const record: Record<string, unknown> = { ...clientRecord(CLIENT_ID, preset, NOW) };
    expect(record.tokenEndpointAuthMethod).toBe("none");
    expect(record.clientSecret).toBeUndefined();
    expect(record.registrationExpiresAt).toBeUndefined();
  });

  it.each([
    "-starts-with-a-hyphen",
    "short",
    "has space in the middle",
    "semi;colon-in-the-id",
    `client:${CLIENT_ID}`,
  ])("refuses the client ID %j", (clientId) => {
    const preset = CLIENT_PRESETS.claude;
    if (preset === undefined) {
      throw new Error("the claude preset is missing");
    }
    expect(() => clientRecord(clientId, preset, NOW)).toThrow();
  });
});

describe("the apps a client can be made for", () => {
  it.each([
    ["claude", "https://claude.ai/api/mcp/auth_callback", false],
    ["claude", "https://claude.com/api/mcp/auth_callback", false],
    ["claude-code", "http://localhost:53124/callback", true],
    ["claude-code", "http://127.0.0.1:8080/callback", true],
    ["live", "http://127.0.0.1:49152/callback", true],
  ])("%s can sign in at %s", async (app, redirectUri, loopback) => {
    const world = makeWorld();
    const client = await createClient(world, CLIENT_PRESETS[app]);
    const page = await call(world, await authorizePath(client, redirectUri));
    expect(page.status).toBe(200);
    const html = await page.text();
    expect(html).toContain(new URL(redirectUri).hostname);
    expect(html.includes("an app on your computer")).toBe(loopback);
  });

  it.each([
    ["claude", "https://claude.ai/api/mcp/other"],
    ["claude", "https://claude.ai.example/api/mcp/auth_callback"],
    ["claude", "http://localhost:53124/callback"],
    ["claude-code", "http://localhost:53124/elsewhere"],
    ["claude-code", "https://localhost/callback"],
    ["claude-code", "http://192.0.2.7:53124/callback"],
    ["live", "http://127.0.0.1:49152/elsewhere"],
    ["live", "https://live.example/callback"],
  ])("%s cannot send access to %s", async (app, redirectUri) => {
    const world = makeWorld();
    const client = await createClient(world, CLIENT_PRESETS[app]);
    const page = await call(world, await authorizePath(client, redirectUri));
    expect(page.status).toBe(400);
    expect(page.headers.get("location")).toBeNull();
  });

  it("completes a sign-in for a stored client", async () => {
    const world = makeWorld();
    expect((await signIn(world, await createClient(world))).status).toBe(302);
  });
});

describe("saving a client that already exists", () => {
  const preset = (app: string) => {
    const found = CLIENT_PRESETS[app];
    if (found === undefined) {
      throw new Error(`the ${app} preset is missing`);
    }
    return found;
  };

  it("accepts the record of that client, read back as JSON", () => {
    const stored = JSON.parse(JSON.stringify(clientRecord(CLIENT_ID, preset("claude"), NOW)));
    expect(isRecordOf(stored, CLIENT_ID, preset("claude"))).toBe(true);
  });

  it("refuses a client made for another app, so it cannot be saved under the wrong name", () => {
    const live = JSON.parse(JSON.stringify(clientRecord(CLIENT_ID, preset("live"), NOW)));
    expect(isRecordOf(live, CLIENT_ID, preset("claude"))).toBe(false);
    const code = JSON.parse(JSON.stringify(clientRecord(CLIENT_ID, preset("claude-code"), NOW)));
    expect(isRecordOf(code, CLIENT_ID, preset("claude"))).toBe(false);
    expect(isRecordOf(code, CLIENT_ID, preset("claude-code"))).toBe(true);
  });

  it("refuses another client's record, a record with an added address, and anything that is no record", () => {
    const claude = preset("claude");
    const stored = clientRecord(CLIENT_ID, claude, NOW);
    expect(isRecordOf(stored, "invented-client-0002", claude)).toBe(false);
    expect(
      isRecordOf(
        { ...stored, redirectUris: [...stored.redirectUris, "https://elsewhere.example/cb"] },
        CLIENT_ID,
        claude,
      ),
    ).toBe(false);
    expect(
      isRecordOf({ ...stored, redirectUris: "https://claude.ai/api/mcp/auth_callback" }, CLIENT_ID, claude),
    ).toBe(false);
    expect(isRecordOf({ ...stored, tokenEndpointAuthMethod: "client_secret_basic" }, CLIENT_ID, claude)).toBe(
      false,
    );
    for (const value of [undefined, null, "", 17, [], {}]) {
      expect(isRecordOf(value, CLIENT_ID, claude)).toBe(false);
    }
  });

  it("knows the form of a client ID", () => {
    expect(isClientId(CLIENT_ID)).toBe(true);
    for (const text of [
      "",
      "short",
      "-starts-with-a-hyphen-0001",
      "has a space in it 0001",
      "x".repeat(65),
    ]) {
      expect(isClientId(text)).toBe(false);
    }
  });
});
