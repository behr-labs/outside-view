// The client IDs saved for `just deploy` to print. Everything here is invented.

import { describe, expect, it } from "vitest";
import {
  connectorInstructions,
  readSavedClients,
  savedClientId,
  savedClientsText,
  withSavedClient,
} from "../scripts/lib/saved-clients.ts";

const CLAUDE = { worker: "outside-view", app: "claude", clientId: "invented-client-0001" };
const CODE = { worker: "outside-view", app: "claude-code", clientId: "invented-client-0002" };
const URL = "https://worker.example/mcp";

describe("the saved clients", () => {
  it("come back as they were written", () => {
    const saved = readSavedClients(savedClientsText([CLAUDE, CODE]));
    expect(saved).toEqual([CLAUDE, CODE]);
    expect(savedClientId(saved, "outside-view", "claude")).toBe(CLAUDE.clientId);
    expect(savedClientId(saved, "outside-view", "claude-code")).toBe(CODE.clientId);
  });

  it("keep one client for a Worker and app: the newest", () => {
    const newer = { ...CLAUDE, clientId: "invented-client-0003" };
    const saved = withSavedClient(withSavedClient([CLAUDE, CODE], newer), newer);
    expect(saved).toEqual([CODE, newer]);
  });

  it("are kept apart by Worker name, so a fork with another name does not show these", () => {
    const fork = { ...CLAUDE, worker: "another-name", clientId: "invented-client-0004" };
    const saved = withSavedClient([CLAUDE], fork);
    expect(savedClientId(saved, "outside-view", "claude")).toBe(CLAUDE.clientId);
    expect(savedClientId(saved, "another-name", "claude")).toBe(fork.clientId);
    expect(savedClientId(saved, "a-third-name", "claude")).toBeUndefined();
  });

  it.each([
    ["not JSON", "{"],
    ["an empty file", ""],
    ["no list", "{}"],
    ["a list that is not one", '{"clients":"invented-client-0001"}'],
    ["a bare list", '[{"worker":"outside-view","app":"claude","client_id":"invented-client-0001"}]'],
  ])("read as empty from %s", (_name, text) => {
    expect(readSavedClients(text)).toEqual([]);
  });

  it("leave out an entry that is not a well-formed client, and keep the rest", () => {
    const text = JSON.stringify({
      clients: [
        { worker: "outside-view", app: "claude", client_id: "short" },
        { worker: "outside-view", app: "claude", client_id: "-starts-with-a-hyphen-0001" },
        { worker: "outside-view", app: "claude", client_id: "has a space in it 0001" },
        { worker: "outside-view", app: "claude", client_id: "line\nbreak-in-client-0001" },
        { worker: "outside-view", app: "claude", client_id: 17 },
        { worker: "Outside View", app: "claude", client_id: "invented-client-0005" },
        { worker: "outside-view", app: "claude\u001b[31m", client_id: "invented-client-0006" },
        { worker: "outside-view", client_id: "invented-client-0007" },
        null,
        "invented-client-0008",
        { worker: "outside-view", app: "claude-code", client_id: CODE.clientId },
      ],
    });
    expect(readSavedClients(text)).toEqual([CODE]);
  });

  it("refuse to save what could not be read back", () => {
    expect(() => withSavedClient([], { ...CLAUDE, clientId: "short" })).toThrow();
    expect(() => withSavedClient([], { ...CLAUDE, worker: "" })).toThrow();
  });
});

describe("what a deploy prints about the connector", () => {
  it("has the address and the client ID together", () => {
    const text = connectorInstructions({
      connectorUrl: URL,
      claudeClientId: CLAUDE.clientId,
      claudeCodeClientId: undefined,
    }).join("\n");
    expect(text).toContain(`URL:              ${URL}`);
    expect(text).toContain(`OAuth client ID:  ${CLAUDE.clientId}`);
    expect(text).toContain("Client secret:    leave empty");
    expect(text).toContain("needs nothing after a deploy");
    expect(text).not.toContain("just client");
    expect(text).not.toContain("Claude Code");
  });

  it("says how to get a client ID when none is saved, and makes none up", () => {
    const text = connectorInstructions({
      connectorUrl: URL,
      claudeClientId: undefined,
      claudeCodeClientId: undefined,
    }).join("\n");
    expect(text).toContain(`URL:              ${URL}`);
    expect(text).toContain("none saved on this computer");
    expect(text).toContain("`just client`");
    expect(text).toContain("`just client claude <ID>`");
  });

  it("adds the Claude Code command when a client for it is saved", () => {
    const text = connectorInstructions({
      connectorUrl: URL,
      claudeClientId: CLAUDE.clientId,
      claudeCodeClientId: CODE.clientId,
    }).join("\n");
    expect(text).toContain(`--client-id ${CODE.clientId} outside-view ${URL}`);
  });
});
