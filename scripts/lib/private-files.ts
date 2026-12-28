// The private files on this machine. See private-dir.ts.

import { homedir } from "node:os";
import { privateDir } from "./private-dir.ts";

export const PRIVATE_DIR = privateDir(process.env, homedir());
export const REFERENCES_FILE = `${PRIVATE_DIR}/secrets.json`;
export const ACCESS_FILE = `${PRIVATE_DIR}/access.json`;
export const CONFIG_FILE = `${PRIVATE_DIR}/config.json`;
export const ADDRESS_FILE = `${PRIVATE_DIR}/address.json`;
export const TERMS_FILE = `${PRIVATE_DIR}/terms.txt`;
