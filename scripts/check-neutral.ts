// Scans for private terms so that nothing personal reaches a tracked file, a
// commit message or the git history.
//
// The terms live in terms.txt in the private folder (scripts/lib/private-dir.ts),
// one per line. That file is never
// tracked. If it does not exist the scan passes, so a clone without one is
// unaffected.
//
// Usage:
//   node scripts/check-neutral.ts --staged            staged files (content and paths)
//   node scripts/check-neutral.ts --message <file>    a commit message file
//   node scripts/check-neutral.ts --push [ref]        the commits on ref (default HEAD) that no remote has yet
//   node scripts/check-neutral.ts --all               every tracked file, ref name, tag message and the full history
//
// Findings name the location and the line number of the term in the terms
// file. The term itself is never printed.

import { execFileSync, spawn } from "node:child_process";
import { existsSync, readFileSync } from "node:fs";
import { createInterface } from "node:readline";
import { committedLines } from "./lib/commit-message.ts";
import { readablePatchLine } from "./lib/git-paths.ts";
import { compileTerms, findMatches, scannableText, type Term } from "./lib/match-terms.ts";
import { TERMS_FILE } from "./lib/private-files.ts";

const MAX_BUFFER = 256 * 1024 * 1024;

const findings: string[] = [];

function git(args: readonly string[]): Buffer {
  return execFileSync("git", args, { maxBuffer: MAX_BUFFER, stdio: ["ignore", "pipe", "pipe"] });
}

function scanText(label: string, text: string, terms: readonly Term[]): void {
  for (const match of findMatches(text, terms)) {
    findings.push(`${label}:${match.textLine}: private term (terms file line ${match.termLine})`);
  }
}

function scanPath(label: string, path: string, terms: readonly Term[]): void {
  for (const match of findMatches(path, terms)) {
    findings.push(`${label}: path contains a private term (terms file line ${match.termLine})`);
  }
}

function listFiles(args: readonly string[]): string[] {
  return git(args)
    .toString("utf8")
    .split("\0")
    .filter((path) => path !== "");
}

function scanStaged(terms: readonly Term[]): void {
  const paths = listFiles(["diff", "--cached", "--name-only", "--diff-filter=ACMR", "-z"]);
  for (const path of paths) {
    scanPath(path, path, terms);
    scanText(path, scannableText(git(["show", `:${path}`])), terms);
  }
}

// The values git's config holds for the variables whose name matches, in the order git reads them. The last
// one is the one in effect.
function configValues(pattern: string): string[] {
  let entries: string;
  try {
    entries = git(["config", "-z", "--get-regexp", pattern]).toString("utf8");
  } catch (error) {
    // Status 1 is git's answer when no variable matches. Anything else is a failure.
    if ((error as { status?: unknown }).status === 1) {
      return [];
    }
    throw error;
  }
  // Each entry is "name\nvalue\0". A variable written with no value has no "\n" and counts as empty.
  return entries
    .split("\0")
    .slice(0, -1)
    .map((entry) => (entry.includes("\n") ? entry.slice(entry.indexOf("\n") + 1) : ""));
}

function scanMessage(file: string, terms: readonly Term[]): void {
  const text = committedLines(readFileSync(file, "utf8"), {
    gitEditor: process.env.GIT_EDITOR,
    cleanup: configValues("^commit\\.cleanup$").at(-1),
    commentString: configValues("^core\\.comment(char|string)$").at(-1),
  });
  scanText("commit message", text, terms);
}

function hasCommits(): boolean {
  try {
    git(["rev-parse", "--verify", "--quiet", "HEAD"]);
    return true;
  } catch {
    return false;
  }
}

function scanTracked(terms: readonly Term[]): void {
  for (const path of listFiles(["ls-files", "-z"])) {
    scanPath(path, path, terms);
    if (!existsSync(path)) {
      continue;
    }
    scanText(path, scannableText(readFileSync(path)), terms);
  }
}

function scanRefs(terms: readonly Term[]): void {
  const refs = git(["for-each-ref", "--format=%(refname)"]).toString("utf8");
  for (const match of findMatches(refs, terms)) {
    findings.push(`ref names: a ref contains a private term (terms file line ${match.termLine})`);
  }
}

// The message of every annotated tag. A tag's message is pushed with the tag and is no part of
// any commit.
function scanTagMessages(terms: readonly Term[]): void {
  const messages = git(["for-each-ref", "--format=%(contents)", "refs/tags"]).toString("utf8");
  for (const match of findMatches(messages, terms)) {
    findings.push(
      `tag messages: a tag's message contains a private term (terms file line ${match.termLine})`,
    );
  }
}

// Streams the message and the patch of every commit that `revisions` selects. Author and
// committer identity are deliberately left out of the format: they are set
// once per clone and are not content.
//
// --cc shows what a merge commit itself changed: the lines that match neither parent. Without it
// git shows no patch for a merge at all. --text shows a change to a binary file as text, where git
// would only say that the file differs.
async function scanCommits(
  label: string,
  revisions: readonly string[],
  terms: readonly Term[],
): Promise<void> {
  if (!hasCommits()) {
    return;
  }
  const child = spawn(
    "git",
    ["log", "--no-color", "-p", "--cc", "--text", "--format=commit %H%n%B", ...revisions],
    {
      stdio: ["ignore", "pipe", "inherit"],
    },
  );
  let commit = "unknown";
  const lines = createInterface({ input: child.stdout, crlfDelay: Number.POSITIVE_INFINITY });
  for await (const line of lines) {
    const header = /^commit ([0-9a-f]{40})$/.exec(line);
    if (header?.[1] !== undefined) {
      commit = header[1].slice(0, 12);
      continue;
    }
    // A changed binary file can hold text with a NUL between its letters. See scannableText.
    // A line of content can look like a header line, so a line that reads differently is searched in both forms.
    const readable = readablePatchLine(line);
    const text = readable === line ? line : `${line}\n${readable}`;
    for (const match of findMatches(text.replaceAll("\0", ""), terms)) {
      findings.push(`${label}, commit ${commit}: private term (terms file line ${match.termLine})`);
    }
  }
  const code: number = await new Promise((resolve) => child.on("close", resolve));
  if (code !== 0) {
    throw new Error(`git log exited with code ${code}`);
  }
}

async function main(): Promise<number> {
  const [mode, argument] = process.argv.slice(2);
  if (mode !== "--staged" && mode !== "--message" && mode !== "--push" && mode !== "--all") {
    console.error("usage: check-neutral.ts --staged | --message <file> | --push [ref] | --all");
    return 2;
  }
  if (!existsSync(TERMS_FILE)) {
    return 0;
  }
  const terms = compileTerms(readFileSync(TERMS_FILE, "utf8").split("\n"));
  if (terms.length === 0) {
    return 0;
  }

  if (mode === "--staged") {
    scanStaged(terms);
  } else if (mode === "--message") {
    if (argument === undefined) {
      console.error("--message needs the path of the commit message file");
      return 2;
    }
    scanMessage(argument, terms);
  } else if (mode === "--push") {
    // The commits as git stored them, so this does not depend on how a message was written or
    // cleaned up. "--" keeps a ref name from being read as an option.
    const ref = argument === undefined || argument === "" ? "HEAD" : argument;
    if (ref.startsWith("-")) {
      console.error("--push needs a ref name");
      return 2;
    }
    await scanCommits("to be pushed", [ref, "--not", "--remotes", "--"], terms);
  } else {
    scanTracked(terms);
    scanRefs(terms);
    scanTagMessages(terms);
    await scanCommits("history", ["--all"], terms);
  }

  if (findings.length === 0) {
    if (mode === "--all") {
      console.log("check-neutral: no private terms in tracked files, ref names, tag messages or history");
    }
    return 0;
  }
  const unique = [...new Set(findings)];
  for (const finding of unique) {
    console.error(finding);
  }
  console.error(
    mode === "--push"
      ? `check-neutral: ${unique.length} finding(s). Rewrite the commit before pushing.`
      : `check-neutral: ${unique.length} finding(s). Remove the term before committing.`,
  );
  return 1;
}

process.exitCode = await main();
