import { describe, expect, it } from "vitest";
import { skillUploadSteps } from "../scripts/lib/skill-package.ts";

describe("skillUploadSteps", () => {
  const text = skillUploadSteps("/out/outside-view-skill.zip", { commit: "abc1234", date: "2026-01-02" });

  it("names the zip and the last change to the skill", () => {
    expect(text).toContain("/out/outside-view-skill.zip");
    expect(text).toContain("abc1234 on 2026-01-02");
  });

  it("says the connector is separate and untouched", () => {
    expect(text).toContain("The connector is separate and this does not touch it");
    expect(text).toContain("the connector is the problem, not the skill");
  });

  it("says so when the skill has uncommitted changes", () => {
    expect(skillUploadSteps("/out/z.zip", undefined)).toContain("uncommitted changes");
  });
});
