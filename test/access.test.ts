// Who gets in. Cloudflare Access does the sign-in; this is the Worker's own
// check of what Access says, which has to hold if Access is ever missing, set
// for another application or given a wider rule.

import { exports } from "cloudflare:workers";
import { describe, expect, it } from "vitest";
import type { AccessSession } from "../src/access.ts";
import { AUD, call, makeWorld, OTHER, OWNER, rpc, signedIn } from "./helpers.ts";

const PATHS = [
  "/",
  "/mcp",
  "/mcp/",
  "/health",
  "/authorize",
  "/callback",
  "/token",
  "/register",
  "/.well-known/x",
];

async function refusalOf(session: AccessSession | undefined): Promise<unknown> {
  const { response, message } = await rpc(makeWorld(), session, "tools/list");
  expect(response.status).toBe(403);
  expect(response.headers.get("cache-control")).toBe("no-store");
  return message?.error;
}

describe("which messages the Worker takes", () => {
  const send = (headers: Record<string, string>, method = "POST") =>
    call(
      makeWorld(),
      "/mcp",
      {
        method,
        headers: { accept: "application/json, text/event-stream", ...headers },
        ...(method === "POST"
          ? { body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/list", params: {} }) }
          : {}),
      },
      signedIn(),
    );

  it("takes JSON, with or without a character set", async () => {
    for (const type of ["application/json", "Application/JSON; charset=utf-8"]) {
      expect((await send({ "content-type": type })).status).toBe(200);
    }
  });

  it("takes no other kind of body", async () => {
    for (const type of [
      "text/plain",
      "text/plain; application/json",
      "application/x-www-form-urlencoded",
      "",
    ]) {
      const response = await send({ "content-type": type });
      expect(response.status, type).toBe(415);
      expect(response.headers.get("cache-control")).toBe("no-store");
    }
  });

  it("takes nothing that a browser says another site's page sent", async () => {
    for (const site of ["cross-site", "same-site", "invented"]) {
      for (const method of ["POST", "GET"]) {
        const response = await send({ "content-type": "application/json", "sec-fetch-site": site }, method);
        expect(response.status, site).toBe(403);
        expect(await response.json()).toMatchObject({ error: "cross_site" });
      }
    }
    for (const site of ["same-origin", "none"]) {
      expect((await send({ "content-type": "application/json", "sec-fetch-site": site })).status).toBe(200);
    }
  });
});

describe("who the Worker serves", () => {
  it("serves the address on the list, in any capitals", async () => {
    for (const email of [OWNER, "Owner@Example.ORG"]) {
      const { response, message } = await rpc(makeWorld(), signedIn(email), "tools/list");
      expect(response.status).toBe(200);
      expect(message?.result).toBeDefined();
    }
  });

  it("refuses a request that did not come through Access, whatever its headers claim", async () => {
    const world = makeWorld();
    const response = await call(world, "/mcp", {
      method: "POST",
      headers: {
        "content-type": "application/json",
        accept: "application/json, text/event-stream",
        "cf-access-authenticated-user-email": OWNER,
        "cf-access-jwt-assertion": "invented",
        cookie: "CF_Authorization=invented",
        authorization: "Bearer invented",
      },
      body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/list", params: {} }),
    });
    expect(response.status).toBe(403);
    expect(await response.json()).toMatchObject({ error: "no_access_session" });
    expect(world.outbound).toEqual([]);
  });

  it("refuses a sign-in to another application", async () => {
    for (const aud of ["b2".repeat(32), AUD.toUpperCase(), "", null, [AUD]]) {
      expect(await refusalOf(signedIn(OWNER, aud))).toBe("wrong_application");
    }
  });

  // What Access passes on a public path and for a service token: the application, and nobody.
  it("refuses a session with no person in it", async () => {
    const nobody: AccessSession[] = [
      { aud: AUD, getIdentity: async () => undefined },
      { aud: AUD, getIdentity: async () => null },
      { aud: AUD, getIdentity: async () => ({}) },
      { aud: AUD, getIdentity: () => Promise.reject(new Error("INVENTED")) },
      signedIn(""),
      signedIn(7),
      signedIn([OWNER]),
    ];
    for (const session of nobody) {
      expect(await refusalOf(session)).toBe("no_identity");
    }
  });

  it("refuses everyone else, look-alikes included", async () => {
    for (const email of [
      OTHER,
      ` ${OWNER}`,
      `${OWNER}.example`,
      `x${OWNER}`,
      "owner@example.org@example.net",
      "owner+x@example.org",
      "example.org",
    ]) {
      expect(await refusalOf(signedIn(email))).toBe("not_allowed");
    }
  });

  it("does not let a Unicode look-alike fold onto a listed address", async () => {
    // The Kelvin sign lower-cases to a plain "k".
    expect("\u212A".toLowerCase()).toBe("k");
    const world = makeWorld({}, ["kim@example.org"]);
    expect((await rpc(world, signedIn("kim@example.org"), "tools/list")).response.status).toBe(200);
    expect((await rpc(world, signedIn("\u212Aim@example.org"), "tools/list")).response.status).toBe(403);
  });

  it("has no public address, and serves only /mcp to someone who signed in", async () => {
    for (const path of PATHS) {
      for (const method of ["GET", "POST", "OPTIONS"]) {
        const stranger = await call(makeWorld(), path, { method });
        expect([path, method, stranger.status]).toEqual([path, method, 403]);
        expect(stranger.headers.get("access-control-allow-origin")).toBeNull();
        if (path !== "/mcp") {
          expect((await call(makeWorld(), path, { method }, signedIn())).status).toBe(404);
        }
      }
    }
  });

  it("answers the same through the Worker's real entry point", async () => {
    // The test runtime has no Access and no ACCESS_CONFIG: a first deploy before it is set up.
    const response = await exports.default.fetch("https://worker.example/health");
    expect(response.status).toBe(500);
    expect(await response.json()).toEqual({
      error: "server_misconfigured",
      message: "ACCESS_CONFIG is not set",
    });
  });
});

describe("a server that is not set up", () => {
  it("serves nobody without a usable ACCESS_CONFIG, and says nothing of what it holds", async () => {
    for (const raw of [undefined, "", "{broken", JSON.stringify({ aud: AUD, allowed_emails: ["zebra"] })]) {
      const world = makeWorld();
      if (raw === undefined) {
        delete world.env.ACCESS_CONFIG;
      } else {
        world.env.ACCESS_CONFIG = raw;
      }
      const { response, message } = await rpc(world, signedIn(), "tools/list");
      expect(response.status).toBe(500);
      expect(message?.error).toBe("server_misconfigured");
      expect(JSON.stringify(message)).not.toMatch(new RegExp(`zebra|${AUD}`));
    }
  });

  it("tells only someone who signed in what else is wrong", async () => {
    const broken = makeWorld("{broken");
    expect((await rpc(broken, undefined, "tools/list")).response.status).toBe(403);
    expect((await rpc(broken, signedIn(), "tools/list")).response.status).toBe(500);

    const noKey = makeWorld();
    noKey.env.OPENROUTER_API_KEY = "";
    expect((await rpc(noKey, undefined, "tools/list")).response.status).toBe(403);
    const { response, message } = await rpc(noKey, signedIn(), "tools/list");
    expect(response.status).toBe(500);
    expect(message).toEqual({ error: "server_misconfigured", message: "OPENROUTER_API_KEY is not set." });
  });
});
