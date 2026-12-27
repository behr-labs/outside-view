import { describe, expect, it } from "vitest";
import example from "../config.example.json" with { type: "json" };
import { DEFAULT_CAPS, DEFAULT_MODELS, DEFAULT_PERSONA } from "../src/config/defaults.ts";
import { ConfigError, parseUserConfig } from "../src/config/schema.ts";

describe("time and effort settings", () => {
  it("default to a budget under 60 seconds, low effort for the second model and medium for the chairman", () => {
    const config = parseUserConfig(undefined);
    expect(config.time).toEqual({ budget_ms: 50_000, max_budget_ms: 225_000, chairman_reserve_ms: 40_000 });
    expect(config.effort).toEqual({ second: "low", chairman: "medium" });
  });

  it("can be set, within limits", () => {
    const config = parseUserConfig(
      JSON.stringify({ time: { budget_ms: 225_000 }, effort: { chairman: "high" } }),
    );
    expect(config.time).toEqual({ budget_ms: 225_000, max_budget_ms: 225_000, chairman_reserve_ms: 40_000 });
    expect(config.effort).toEqual({ second: "low", chairman: "high" });
    // Longer than any client waits, or too short to be a call at all, is refused.
    expect(() => parseUserConfig(JSON.stringify({ time: { budget_ms: 300_000 } }))).toThrow(/time.budget_ms/);
    expect(() => parseUserConfig(JSON.stringify({ time: { budget_ms: 10 } }))).toThrow(/time.budget_ms/);
    expect(() => parseUserConfig(JSON.stringify({ effort: { second: "minimal" } }))).toThrow(/effort.second/);
  });
});

describe("USER_CONFIG parsing", () => {
  it("uses every default when the value is missing or blank", () => {
    for (const raw of [undefined, "", "  \n"]) {
      const config = parseUserConfig(raw);
      expect(config.allowed_github_ids).toEqual([]);
      expect(config.denylist).toEqual([]);
      expect(config.persona).toBe(DEFAULT_PERSONA);
      expect(config.lenses).toEqual({});
      expect(config.region).toBe("global");
      expect(config.models).toEqual(DEFAULT_MODELS);
      expect(config.caps).toEqual(DEFAULT_CAPS);
    }
  });

  it("applies overrides and keeps defaults for the rest", () => {
    const config = parseUserConfig(
      JSON.stringify({
        allowed_github_ids: [4242],
        persona: "an invented reader",
        denylist: ["Zebra Plan"],
        lenses: { cfo: "An invented lens." },
        models: { chairman: "example/judge-1" },
        caps: { max_input_chars: 500 },
      }),
    );
    expect(config.allowed_github_ids).toEqual([4242]);
    expect(config.persona).toBe("an invented reader");
    expect(config.denylist).toEqual(["Zebra Plan"]);
    expect(config.lenses).toEqual({ cfo: "An invented lens." });
    expect(config.models).toEqual({ ...DEFAULT_MODELS, chairman: "example/judge-1" });
    expect(config.caps).toEqual({ ...DEFAULT_CAPS, max_input_chars: 500 });
  });

  // Regression: the example used to allowlist a real-looking ID, so a copy
  // uploaded unchanged let a stranger's GitHub account sign in.
  it("refuses the committed example until its placeholder ID is replaced", () => {
    expect(() => parseUserConfig(JSON.stringify(example))).toThrow(ConfigError);
    expect(() => parseUserConfig(JSON.stringify({ ...example, allowed_github_ids: [42] }))).not.toThrow();
  });

  // Regression: the example shipped sample terms, one an ordinary word, so a
  // copy uploaded unchanged refused everyday questions.
  it("ships the example with an empty denylist", () => {
    expect(example.denylist).toEqual([]);
  });

  it.each([
    ["malformed JSON", "{not json"],
    ["a non-object", "[1,2]"],
    ["an unknown key", JSON.stringify({ allow_everyone: true })],
    ["an unknown nested key", JSON.stringify({ models: { third: "example/x" } })],
    ["a login name instead of a numeric ID", JSON.stringify({ allowed_github_ids: ["someone"] })],
    ["a negative ID", JSON.stringify({ allowed_github_ids: [-1] })],
    ["a model ID without a vendor", JSON.stringify({ models: { second: "novendor" } })],
    ["an alias that is not a latest one", JSON.stringify({ models: { second: "~vendor/model" } })],
    ["an alias with a variant suffix", JSON.stringify({ models: { second: "~vendor/family-latest:free" } })],
    ["an empty denylist term", JSON.stringify({ denylist: [" "] })],
    ["a bad lens name", JSON.stringify({ lenses: { "Bad Name": "text" } })],
    ["an unknown region", JSON.stringify({ region: "moon" })],
  ])("fails closed on %s", (_label, raw) => {
    expect(() => parseUserConfig(raw)).toThrow(ConfigError);
  });

  it("never echoes configured values in the error", () => {
    const secretish = "zebra-plan-term";
    try {
      parseUserConfig(
        JSON.stringify({
          persona: 7,
          denylist: [secretish],
          extra: secretish,
          lenses: { "Zebra-Plan-Term": 1 },
        }),
      );
      expect.unreachable();
    } catch (error) {
      expect(error).toBeInstanceOf(ConfigError);
      expect((error as Error).message.toLowerCase()).not.toContain(secretish);
    }
  });
});
