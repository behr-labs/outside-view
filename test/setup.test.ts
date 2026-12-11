import { describe, expect, it } from "vitest";
import {
  accountByIdUrl,
  accountUrl,
  alreadyDeployed,
  firstConfigText,
  foundAccount,
  missingSecrets,
  nodeIsNewEnough,
  REQUIRED_SECRETS,
  readAccount,
  readDeployRecord,
  readYesNo,
  secretNames,
} from "../scripts/lib/setup-plan.ts";
import { parseUserConfig } from "../src/config/schema.ts";

// Every login, ID and address here is invented.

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
      { name: "OPENROUTER_API_KEY", type: "secret_text" },
      { name: "USER_CONFIG", type: "secret_text" },
    ]);
    expect(secretNames(output)).toEqual(["OPENROUTER_API_KEY", "USER_CONFIG"]);
    expect(missingSecrets(secretNames(output))).toEqual(["GITHUB_CLIENT_ID", "GITHUB_CLIENT_SECRET"]);
  });

  it("finds nothing missing when all three are there", () => {
    expect(missingSecrets([...REQUIRED_SECRETS, "USER_CONFIG"])).toEqual([]);
  });

  it("treats a list it cannot read as everything missing, so the person is asked", () => {
    for (const output of ["", "not json", "{}", '[{"type":"secret_text"}]', "[1]", "[null]"]) {
      expect(secretNames(output)).toBeUndefined();
    }
    expect(missingSecrets(undefined)).toEqual([...REQUIRED_SECRETS]);
  });
});

describe("the account the person types", () => {
  it("reads a number as the user ID", () => {
    expect(readAccount(" 4242 ")).toEqual({ kind: "id", id: 4242 });
  });

  it("reads a login, with or without the at sign", () => {
    expect(readAccount("wombat-42")).toEqual({ kind: "login", login: "wombat-42" });
    expect(readAccount("@Wombat")).toEqual({ kind: "login", login: "Wombat" });
    expect(readAccount("@123")).toEqual({ kind: "login", login: "123" });
  });

  it("refuses anything that is neither", () => {
    for (const typed of [
      "",
      "-wombat",
      "wombat-",
      "wom--bat",
      "wombat/../orgs",
      "wombat?x=1",
      "wombat bat",
      "w".repeat(40),
      "wombat\nx",
      "https://github.com/wombat",
    ]) {
      expect(readAccount(typed)).toEqual({ kind: "invalid" });
    }
  });

  it("builds the lookup address only from a valid login", () => {
    expect(accountUrl("wombat-42")).toBe("https://api.github.com/users/wombat-42");
    expect(() => accountUrl("wombat/../orgs")).toThrow();
    expect(accountByIdUrl(4242)).toBe("https://api.github.com/user/4242");
    expect(() => accountByIdUrl(0)).toThrow();
    expect(() => accountByIdUrl(1.5)).toThrow();
    expect(() => accountUrl("")).toThrow();
  });
});

describe("GitHub's reply to the lookup", () => {
  it("takes a person's account", () => {
    expect(foundAccount({ id: 4242, login: "wombat", type: "User", name: "ignored" })).toEqual({
      id: 4242,
      login: "wombat",
    });
  });

  it("refuses an organisation, a bot and anything malformed", () => {
    for (const body of [
      null,
      "wombat",
      {},
      { id: 4242, login: "wombat", type: "Organization" },
      { id: 4242, login: "wombat", type: "Bot" },
      { id: "4242", login: "wombat", type: "User" },
      { id: 0, login: "wombat", type: "User" },
      { id: 1.5, login: "wombat", type: "User" },
      { id: 4242, login: "wom bat", type: "User" },
      { id: 4242, type: "User" },
    ]) {
      expect(foundAccount(body)).toBeUndefined();
    }
  });
});

describe("the first settings file", () => {
  it("is a configuration the Worker accepts, allowing exactly that account", () => {
    const text = firstConfigText(4242);
    expect(JSON.parse(text)).toEqual({ allowed_github_ids: [4242] });
    expect(parseUserConfig(text).allowed_github_ids).toEqual([4242]);
  });

  it("is never written for something that is not an ID", () => {
    for (const id of [0, -1, 1.5, Number.NaN, Number.MAX_SAFE_INTEGER + 2]) {
      expect(() => firstConfigText(id)).toThrow();
    }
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
    github_oauth_app: {
      application_name: "Outside View",
      homepage_url: "https://example-worker.invalid",
      authorization_callback_url: "https://example-worker.invalid/callback",
    },
  };

  it("is read into the values the next steps print", () => {
    expect(readDeployRecord(JSON.stringify(record))).toEqual({
      commit: "abc123",
      workerUrl: "https://example-worker.invalid",
      connectorUrl: "https://example-worker.invalid/mcp",
      appName: "Outside View",
      callbackUrl: "https://example-worker.invalid/callback",
    });
  });

  it("is refused when a value is missing, empty or not an https address", () => {
    const { github_oauth_app: _app, ...noApp } = record;
    for (const bad of [
      "",
      "[]",
      "null",
      JSON.stringify(noApp),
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
