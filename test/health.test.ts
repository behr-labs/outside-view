import { exports } from "cloudflare:workers";
import { describe, expect, it } from "vitest";
import pkg from "../package.json" with { type: "json" };
import { call, makeWorld } from "./helpers.ts";

const ORIGIN = "https://worker.example";

describe("GET /health", () => {
  it("returns only name, version and commit", async () => {
    const response = await exports.default.fetch(`${ORIGIN}/health`);
    expect(response.status).toBe(200);
    const body = (await response.json()) as Record<string, unknown>;
    expect(Object.keys(body).sort()).toEqual(["commit", "name", "version"]);
    expect(body.name).toBe(pkg.name);
    expect(body.version).toBe(pkg.version);
    expect(typeof body.commit).toBe("string");
  });

  it("is not cached and sets no cookie", async () => {
    const response = await exports.default.fetch(`${ORIGIN}/health`);
    expect(response.headers.get("cache-control")).toBe("no-store");
    expect(response.headers.getSetCookie()).toEqual([]);
  });

  it("ignores a query string", async () => {
    const response = await exports.default.fetch(`${ORIGIN}/health?x=1`);
    const body = (await response.json()) as Record<string, unknown>;
    expect(Object.keys(body).sort()).toEqual(["commit", "name", "version"]);
  });

  it("still answers when the configuration is broken", async () => {
    const response = await call(makeWorld("{broken"), "/health");
    expect(response.status).toBe(200);
  });
});
