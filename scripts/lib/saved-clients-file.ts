// Reads and writes the saved client IDs (saved-clients.ts) in the private
// folder on this computer.

import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { PRIVATE_DIR } from "./private-files.ts";
import { readSavedClients, type SavedClient, savedClientsText, withSavedClient } from "./saved-clients.ts";

export const SAVED_CLIENTS_FILE = `${PRIVATE_DIR}/clients.json`;

/** What is saved. A missing or unreadable file is an empty list. */
export function loadSavedClients(): readonly SavedClient[] {
  if (!existsSync(SAVED_CLIENTS_FILE)) {
    return [];
  }
  try {
    return readSavedClients(readFileSync(SAVED_CLIENTS_FILE, "utf8"));
  } catch {
    return [];
  }
}

/** Saves `client` in place of what was saved for the same Worker and app. Returns false if the file cannot be written. */
export function saveClient(client: SavedClient): boolean {
  try {
    mkdirSync(PRIVATE_DIR, { recursive: true, mode: 0o700 });
    writeFileSync(SAVED_CLIENTS_FILE, savedClientsText(withSavedClient(loadSavedClients(), client)), {
      mode: 0o600,
    });
    return true;
  } catch {
    return false;
  }
}
