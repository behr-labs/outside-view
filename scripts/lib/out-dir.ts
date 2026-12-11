// Where the scripts leave what they produce: deploy.json, smoke.json and the
// skill zip that is uploaded to claude.ai.
//
// The default is ~/.cache/outside-view, a folder of the user's own. A fixed
// name under /tmp would be shared ground: another account on the machine could
// make the folder first, and then read the results, have one written through a
// link it planted, or swap the zip before it is uploaded. So the default folder
// is created for its owner alone, and it is refused unless it is a real
// directory, not a link, that the current user owns and that no other account
// can write to.
//
// A folder named in OUTSIDE_VIEW_OUT_DIR is the user's own choice. It is
// created if missing and used as it is, with no such check: whoever names it
// keeps it, and the folders above it, out of other accounts' reach.
//
// In either kind of folder a result is never written in place: whatever is at
// its path is removed and the file is created anew.
//
// The file-system calls are passed in, so this can be tested without one.

/** What lstat reports about the folder. */
export interface FolderStat {
  isDirectory(): boolean;
  readonly uid: number;
  readonly mode: number;
}

/** The file-system calls used here. Each has the shape of its node:fs namesake. */
export interface OutDirFs {
  mkdirSync(path: string, options: { recursive: true; mode?: number }): unknown;
  lstatSync(path: string): FolderStat;
  rmSync(path: string, options: { force: true }): void;
  writeFileSync(path: string, text: string, options: { mode: number; flag: "wx" }): void;
}

export interface OutDir {
  readonly dir: string;
  /** Set when the folder must not be used: what is wrong with it. */
  readonly problem?: string;
}

export function defaultOutDir(home: string): string {
  return `${home.replace(/\/+$/, "")}/.cache/outside-view`;
}

/**
 * Why the default folder must not be used, or undefined when it may be.
 * `uid` is the current user's ID, or undefined on a platform that has none
 * (Windows), where owner and mode say nothing and only the kind is checked.
 */
export function folderProblem(found: FolderStat, uid: number | undefined): string | undefined {
  if (!found.isDirectory()) {
    return "is not a real directory";
  }
  if (uid === undefined) {
    return undefined;
  }
  if (found.uid !== uid) {
    return "belongs to another account";
  }
  if ((found.mode & 0o022) !== 0) {
    return "can be written to by other accounts";
  }
  return undefined;
}

/**
 * Makes sure the output folder exists and says where it is. Only an unset
 * OUTSIDE_VIEW_OUT_DIR gives the default, and only the default is checked.
 * `home` is called only when the default is in use.
 */
export function prepareOutDir(
  env: Readonly<Record<string, string | undefined>>,
  home: () => string,
  uid: number | undefined,
  fs: OutDirFs,
): OutDir {
  const named = env.OUTSIDE_VIEW_OUT_DIR;
  if (named !== undefined) {
    fs.mkdirSync(named, { recursive: true });
    return { dir: named };
  }
  const dir = defaultOutDir(home());
  fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
  const problem = folderProblem(fs.lstatSync(dir), uid);
  return problem === undefined ? { dir } : { dir, problem };
}

/**
 * Writes a result as a new file that only its owner can read. Whatever is at
 * the path is removed first, and the file is then created exclusively, which
 * fails rather than follow a link. So a file or link that someone else put
 * there is never written through and never keeps its owner or mode.
 */
export function writeFresh(path: string, text: string, fs: OutDirFs): void {
  fs.rmSync(path, { force: true });
  fs.writeFileSync(path, text, { mode: 0o600, flag: "wx" });
}
