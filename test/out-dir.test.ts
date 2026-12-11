import { describe, expect, it } from "vitest";
import {
  defaultOutDir,
  type FolderStat,
  folderProblem,
  type OutDirFs,
  prepareOutDir,
  writeFresh,
} from "../scripts/lib/out-dir.ts";

// Invented paths and user IDs. No test here touches a real file system: every
// call goes to a stand-in.
const HOME = "/home/someone";
const DEFAULT_DIR = "/home/someone/.cache/outside-view";
const NAMED_DIR = "/elsewhere/out";
const RESULT = "/elsewhere/out/deploy.json";
const NOTES = "/home/someone/notes.txt";
const ME = 1001;
const SOMEONE_ELSE = 1002;

const folder = (directory: boolean, uid: number, mode: number): FolderStat => ({
  isDirectory: () => directory,
  uid,
  mode,
});
const OWN_AND_PRIVATE = folder(true, ME, 0o40700);
const A_LINK = folder(false, ME, 0o120777);
const SOMEONE_ELSES = folder(true, SOMEONE_ELSE, 0o40700);
const GROUP_WRITABLE = folder(true, ME, 0o40770);

/** Records every call, and reports `found` as what is at the folder's path. */
function recording(found: FolderStat = OWN_AND_PRIVATE): { fs: OutDirFs; calls: unknown[][] } {
  const calls: unknown[][] = [];
  const fs: OutDirFs = {
    mkdirSync: (...args) => {
      calls.push(["mkdir", ...args]);
    },
    lstatSync: (...args) => {
      calls.push(["lstat", ...args]);
      return found;
    },
    rmSync: (...args) => {
      calls.push(["rm", ...args]);
    },
    writeFileSync: (...args) => {
      calls.push(["write", ...args]);
    },
  };
  return { fs, calls };
}

const home = (): string => HOME;
const homeNotNeeded = (): string => {
  throw new Error("the home folder was looked up");
};

describe("the default output directory", () => {
  const created = [
    ["mkdir", DEFAULT_DIR, { recursive: true, mode: 0o700 }],
    ["lstat", DEFAULT_DIR],
  ];

  it("is a folder of the user's own", () => {
    expect(defaultOutDir(HOME)).toBe(DEFAULT_DIR);
    expect(defaultOutDir(`${HOME}/`)).toBe(DEFAULT_DIR);
  });

  it("is created for its owner alone, then checked", () => {
    const { fs, calls } = recording();
    expect(prepareOutDir({}, home, ME, fs)).toStrictEqual({ dir: DEFAULT_DIR });
    expect(calls).toStrictEqual(created);
  });

  it("is refused when it is a link, belongs to another account or can be written to by others", () => {
    const refused: [FolderStat, string][] = [
      [A_LINK, "is not a real directory"],
      [SOMEONE_ELSES, "belongs to another account"],
      [GROUP_WRITABLE, "can be written to by other accounts"],
      [folder(true, ME, 0o40702), "can be written to by other accounts"],
      [folder(true, ME, 0o40777), "can be written to by other accounts"],
    ];
    for (const [found, problem] of refused) {
      const { fs, calls } = recording(found);
      expect(prepareOutDir({}, home, ME, fs)).toStrictEqual({ dir: DEFAULT_DIR, problem });
      // Nothing was removed or written on the way to the refusal.
      expect(calls).toStrictEqual(created);
    }
  });

  it("is accepted when others can read it but not write to it", () => {
    expect(folderProblem(folder(true, ME, 0o40755), ME)).toBeUndefined();
  });

  it("is checked for its kind alone on a platform with no user IDs", () => {
    expect(folderProblem(folder(true, 0, 0o40666), undefined)).toBeUndefined();
    expect(folderProblem(folder(false, 0, 0o120666), undefined)).toBe("is not a real directory");
  });
});

describe("a folder named in OUTSIDE_VIEW_OUT_DIR", () => {
  it("is created if missing and used as it is, with no check", () => {
    for (const found of [OWN_AND_PRIVATE, A_LINK, SOMEONE_ELSES, GROUP_WRITABLE]) {
      const { fs, calls } = recording(found);
      const env = { OUTSIDE_VIEW_OUT_DIR: NAMED_DIR };
      expect(prepareOutDir(env, homeNotNeeded, ME, fs)).toStrictEqual({ dir: NAMED_DIR });
      expect(calls).toStrictEqual([["mkdir", NAMED_DIR, { recursive: true }]]);
    }
  });

  it("is taken as given even when the variable is empty: only an unset one gives the default", () => {
    const { fs, calls } = recording();
    expect(prepareOutDir({ OUTSIDE_VIEW_OUT_DIR: "" }, homeNotNeeded, ME, fs)).toStrictEqual({ dir: "" });
    expect(calls).toStrictEqual([["mkdir", "", { recursive: true }]]);
  });
});

describe("writing a result", () => {
  /** Keeps files by path: text, or a link to another path. Creating a file at a taken path fails. */
  function keeping(start: Readonly<Record<string, string | { link: string }>>) {
    const files = new Map(Object.entries(start));
    const { fs } = recording();
    const keeper: OutDirFs = {
      ...fs,
      rmSync: (path) => {
        files.delete(path);
      },
      writeFileSync: (path, text) => {
        if (files.has(path)) {
          throw new Error("EEXIST");
        }
        files.set(path, text);
      },
    };
    return { files, keeper };
  }

  it("removes what is at the path, then creates the file exclusively and for its owner alone", () => {
    const { fs, calls } = recording();
    writeFresh(RESULT, "{}\n", fs);
    expect(calls).toStrictEqual([
      ["rm", RESULT, { force: true }],
      ["write", RESULT, "{}\n", { mode: 0o600, flag: "wx" }],
    ]);
  });

  it("replaces a link that was put at the path and leaves the file it points at alone", () => {
    const { files, keeper } = keeping({ [RESULT]: { link: NOTES }, [NOTES]: "keep" });
    writeFresh(RESULT, "{}\n", keeper);
    expect(files.get(RESULT)).toBe("{}\n");
    expect(files.get(NOTES)).toBe("keep");
  });

  it("gives up when a link is put back before the file is created", () => {
    const { files, keeper } = keeping({ [NOTES]: "keep" });
    const raced: OutDirFs = {
      ...keeper,
      rmSync: (path) => {
        files.set(path, { link: NOTES });
      },
    };
    expect(() => writeFresh(RESULT, "{}\n", raced)).toThrow("EEXIST");
    expect(files.get(NOTES)).toBe("keep");
  });
});
