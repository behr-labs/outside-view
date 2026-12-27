import { describe, expect, it } from "vitest";
import { accessSettings, CLAUDE_CALLBACKS, connectorInstructions } from "../scripts/lib/connector.ts";
import {
  accessConfigText,
  alreadyDeployed,
  missingSecrets,
  nodeIsNewEnough,
  REQUIRED_SECRETS,
  readDeployRecord,
  readYesNo,
  secretNames,
} from "../scripts/lib/setup-plan.ts";
import { parseAccessConfig } from "../src/config/schema.ts";

// Every address here is invented.

describe("the Node version check", () => {
  it("accepts 24 and later and refuses anything older or unreadable", () => {
    expect(nodeIsNewEnough("24.0.0")).toBe(true);
    expect(nodeIsNewEnough("26.1.3")).toBe(true);
    expect(nodeIsNewEnough("22.19.0")).toBe(false);
    expect(nodeIsNewEnough("")).toBe(false);
    expect(nodeIsNewEnough("next")).toBe(false);
  });
});

describe("which secrets are still to set", () => {
  it("reads the names from Wrangler's list", () => {
    const output = JSON.stringify([
      { name: "ACCESS_CONFIG", type: "secret_text" },
      { name: "USER_CONFIG", type: "secret_text" },
    ]);
    expect(secretNames(output)).toEqual(["ACCESS_CONFIG", "USER_CONFIG"]);
    expect(missingSecrets(secretNames(output))).toEqual(["OPENROUTER_API_KEY"]);
  });

  it("finds nothing missing when the key is there", () => {
    expect(missingSecrets([...REQUIRED_SECRETS, "USER_CONFIG"])).toEqual([]);
  });

  it("treats a list it cannot read as everything missing, so the person is asked", () => {
    for (const output of ["", "not json", "{}", '[{"type":"secret_text"}]', "[1]", "[null]"]) {
      expect(secretNames(output)).toBeUndefined();
    }
    expect(missingSecrets(undefined)).toEqual([...REQUIRED_SECRETS]);
  });
});

describe("the first list of who may sign in", () => {
  const aud = "a1".repeat(32);

  it("is one the Worker accepts, allowing exactly that address", () => {
    const text = accessConfigText(` ${aud.toUpperCase()} `, " Owner@Example.org ") ?? "";
    expect(parseAccessConfig(text)).toEqual({ aud, allowed_emails: ["owner@example.org"] });
    expect(JSON.parse(text)).toEqual(parseAccessConfig(text));
  });

  it.each([
    ["", "owner@example.org"],
    ["a1", "owner@example.org"],
    [`${aud}a1`, "owner@example.org"],
    ["g".repeat(64), "owner@example.org"],
    [aud, ""],
    [aud, "owner"],
    [aud, "@example.org"],
    [aud, "*@example.org"],
    [aud, "owner@example.org, two@example.org"],
  ])("is not written for %j and %j", (tag, email) => {
    expect(accessConfigText(tag, email)).toBeUndefined();
  });
});

describe("what the scripts say about connecting", () => {
  it("names both of Claude's addresses, and never a rule for everyone", () => {
    const text = accessSettings().join("\n");
    for (const address of CLAUDE_CALLBACKS) {
      expect(text).toContain(address);
    }
    expect(text).toContain("Never Everyone");
  });

  it("gives the connector's address and leaves the client fields empty", () => {
    const text = connectorInstructions("https://worker.example/mcp").join("\n");
    expect(text).toContain("URL:              https://worker.example/mcp");
    expect(text.match(/leave empty/g)).toHaveLength(2);
  });
});

describe("a yes-or-no answer", () => {
  it("takes the default when empty, and asks again when unclear", () => {
    expect(readYesNo("", true)).toBe(true);
    expect(readYesNo("  ", false)).toBe(false);
    expect(readYesNo("Y", false)).toBe(true);
    expect(readYesNo("yes", false)).toBe(true);
    expect(readYesNo("n", true)).toBe(false);
    expect(readYesNo("NO", true)).toBe(false);
    expect(readYesNo("maybe", true)).toBeUndefined();
  });
});

describe("the record a deploy leaves", () => {
  const record = {
    commit: "abc123",
    worker_url: "https://example-worker.invalid",
    connector_url: "https://example-worker.invalid/mcp",
  };

  it("is read into the values the next steps print", () => {
    expect(readDeployRecord(JSON.stringify(record))).toEqual({
      commit: "abc123",
      workerUrl: "https://example-worker.invalid",
      connectorUrl: "https://example-worker.invalid/mcp",
    });
  });

  it("is refused when a value is missing, empty or not an https address", () => {
    const { connector_url: _connector, ...noConnector } = record;
    for (const bad of [
      "",
      "[]",
      "null",
      JSON.stringify(noConnector),
      JSON.stringify({ ...record, commit: "" }),
      JSON.stringify({ ...record, connector_url: 7 }),
      JSON.stringify({ ...record, worker_url: "http://example-worker.invalid" }),
    ]) {
      expect(readDeployRecord(bad)).toBeUndefined();
    }
  });

  it("skips the deploy only for the commit that is checked out", () => {
    const read = readDeployRecord(JSON.stringify(record));
    expect(alreadyDeployed(read, "abc123")).toBe(true);
    expect(alreadyDeployed(read, "def456")).toBe(false);
    expect(alreadyDeployed(read, "")).toBe(false);
    expect(alreadyDeployed(undefined, "abc123")).toBe(false);
  });
});
