// Small helpers shared by the scripts. Node built-ins only.

import { spawnSync } from "node:child_process";
import { lstatSync, mkdirSync, rmSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import { type OutDirFs, prepareOutDir, writeFresh } from "./out-dir.ts";

/** Wrangler is always the locked local copy, never a fresh download. */
export const WRANGLER: readonly string[] = ["npx", "--no-install", "wrangler"];

const FS: OutDirFs = { mkdirSync, lstatSync, rmSync, writeFileSync };

/**
 * Where scripts leave machine-readable results: ~/.cache/outside-view, which is
 * created for its owner alone and refused if it is a link, belongs to another
 * account or can be written to by others. Override with OUTSIDE_VIEW_OUT_DIR:
 * a folder named there is used as it is, with no such check. See out-dir.ts.
 */
export function outDir(): string {
  const { dir, problem } = prepareOutDir(process.env, homedir, process.getuid?.(), FS);
  if (problem !== undefined) {
    fail(
      `output directory: refusing ${dir}, which ${problem}. Repair it or name another in OUTSIDE_VIEW_OUT_DIR.`,
    );
  }
  return dir;
}

/** Replaces the result file, never writing through what is already at its path. */
export function writeResult(name: string, data: unknown): string {
  const path = join(outDir(), name);
  writeFresh(path, `${JSON.stringify(data, null, 2)}\n`, FS);
  return path;
}

export interface Captured {
  readonly status: number;
  readonly stdout: string;
  readonly stderr: string;
}

/** Runs a command and captures its output. `input`, if given, is written to stdin. */
export function capture(
  command: readonly string[],
  input?: string,
  extraEnv: Readonly<Record<string, string>> = {},
): Captured {
  const [file, ...args] = command;
  if (file === undefined) {
    throw new Error("empty command");
  }
  const result = spawnSync(file, args, {
    input,
    encoding: "utf8",
    maxBuffer: 64 * 1024 * 1024,
    env: { ...process.env, WRANGLER_SEND_METRICS: "false", ...extraEnv },
  });
  if (result.error !== undefined) {
    throw result.error;
  }
  return { status: result.status ?? 1, stdout: result.stdout, stderr: result.stderr };
}

/** Runs a command attached to the terminal, for steps that prompt or show progress. */
export function interactive(command: readonly string[]): number {
  const [file, ...args] = command;
  if (file === undefined) {
    throw new Error("empty command");
  }
  const result = spawnSync(file, args, {
    stdio: "inherit",
    env: { ...process.env, WRANGLER_SEND_METRICS: "false" },
  });
  if (result.error !== undefined) {
    throw result.error;
  }
  return result.status ?? 1;
}

export function fail(message: string): never {
  console.error(message);
  process.exit(1);
}
