import { describe, expect, it } from "vitest";
import example from "../address.example.json" with { type: "json" };
import { addressArguments, parseAddress } from "../scripts/lib/address.ts";
import wranglerConfig from "../wrangler.jsonc?raw";

// Every name here is invented.

describe("the address file", () => {
  it("gives the hostname", () => {
    expect(parseAddress('{ "hostname": "tool.example.com" }')).toBe("tool.example.com");
    expect(parseAddress(JSON.stringify(example))).toBe(example.hostname);
  });

  it("refuses anything that is not a plain hostname", () => {
    for (const hostname of [
      "",
      "example",
      "https://tool.example.com",
      "tool.example.com/mcp",
      "tool.example.com:8443",
      "Tool.example.com",
      "*.example.com",
      "-tool.example.com",
      "--name.example.com",
      "tool..example.com",
      " tool.example.com",
      "tool.example.com\n",
      `${"a".repeat(64)}.example.com`,
      `${"a.".repeat(130)}com`,
      "tool.someone.workers.dev",
    ]) {
      expect(() => parseAddress(JSON.stringify({ hostname })), hostname).toThrow();
    }
  });

  it("refuses a file of another shape", () => {
    for (const raw of [
      "",
      "not json",
      "null",
      "[]",
      "{}",
      '{"hostname":1}',
      '{"hostname":"a.example","port":1}',
    ]) {
      expect(() => parseAddress(raw), raw).toThrow();
    }
  });
});

describe("what a deploy is told", () => {
  it("names the address when there is one, and nothing otherwise", () => {
    expect(addressArguments("tool.example.com")).toEqual(["--domain", "tool.example.com"]);
    expect(addressArguments(undefined)).toEqual([]);
  });

  // Unset, Wrangler serves from workers.dev only when a deploy names no other
  // address. Set to true, it would leave the old address on beside the new one.
  it("leaves workers_dev out of the Wrangler config", () => {
    expect(wranglerConfig).not.toMatch(/^\s*"workers_dev"/m);
  });
});
