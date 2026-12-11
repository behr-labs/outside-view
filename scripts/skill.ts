// Builds the zip that claude.ai takes as a skill upload, from skill/SKILL.md,
// and prints what to do with it. Uploads nothing: the user does that by hand.
// The zip holds one folder with SKILL.md in it, and nothing private.

import { copyFileSync, mkdirSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { capture, fail, outDir } from "./lib/run.ts";
import { SKILL_FOLDER, SKILL_ZIP, type SkillChange, skillUploadSteps } from "./lib/skill-package.ts";

const SOURCE = "skill/SKILL.md";

function lastChange(): SkillChange | undefined {
  if (capture(["git", "status", "--porcelain", "--", SOURCE]).stdout.trim() !== "") {
    return undefined;
  }
  const log = capture(["git", "log", "-1", "--format=%h %cs", "--", SOURCE]);
  const [commit, date] = log.stdout.trim().split(" ");
  return log.status === 0 && commit !== undefined && date !== undefined ? { commit, date } : undefined;
}

const zipPath = join(outDir(), SKILL_ZIP);
const scratch = mkdtempSync(join(tmpdir(), "outside-view-skill-"));
try {
  mkdirSync(join(scratch, SKILL_FOLDER));
  copyFileSync(SOURCE, join(scratch, SKILL_FOLDER, "SKILL.md"));
  rmSync(zipPath, { force: true });
  const zipped = capture([
    "sh",
    "-c",
    'cd "$1" && zip -q -r -X "$2" "$3"',
    "sh",
    scratch,
    zipPath,
    SKILL_FOLDER,
  ]);
  if (zipped.status !== 0) {
    fail("skill: building the zip failed. Is the zip command installed?");
  }
} finally {
  rmSync(scratch, { recursive: true, force: true });
}

console.log(skillUploadSteps(zipPath, lastChange()));
