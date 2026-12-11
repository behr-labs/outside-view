// What `just skill` tells the user once the zip is built. Pure, so it can be
// tested without a filesystem.
//
// The skill and the connector are two separate things in claude.ai. Uploading
// the skill never adds, removes or repairs the connector, and a server deploy
// never changes the skill. The text says so every time, because mixing the two
// up is the mistake this recipe exists to prevent.

/** The folder name inside the zip. claude.ai takes the skill's name from SKILL.md. */
export const SKILL_FOLDER = "outside-view";

/** The zip's file name. */
export const SKILL_ZIP = "outside-view-skill.zip";

export interface SkillChange {
  /** Short commit hash of the last commit that changed skill/SKILL.md. */
  readonly commit: string;
  /** Its date, YYYY-MM-DD. */
  readonly date: string;
}

export function skillUploadSteps(zipPath: string, lastChange: SkillChange | undefined): string {
  const changed =
    lastChange === undefined
      ? "skill/SKILL.md has uncommitted changes or no history here."
      : `skill/SKILL.md last changed in ${lastChange.commit} on ${lastChange.date}.`;
  return [
    `Skill zip: ${zipPath}`,
    changed,
    "",
    "This zip is the skill only. To install or update it in claude.ai:",
    "  1. Open the Skills settings and delete the old outside-view skill if it is listed.",
    "  2. Upload this zip as a new skill and turn it on.",
    "",
    "The connector is separate and this does not touch it. Leave it as it is.",
    "If the tools are missing in a chat, the connector is the problem, not the skill:",
    "add the connector URL as a custom connector (INSTALL.md, step 7).",
  ].join("\n");
}
