import { describe, expect, it } from "vitest";
import skill from "../skill/SKILL.md?raw";
import { BUILT_IN_LENSES } from "../src/config/lenses.ts";

// The skill file and the built-in lenses describe the same seats. This keeps them in step.
function lensRows(): Map<string, string> {
  const rows = new Map<string, string>();
  for (const line of skill.split("\n")) {
    // The formatter may pad table cells, so allow any spacing around them.
    const match = /^\|\s*`([a-z_]+)`\s*\|\s*(.+?)\s*\|$/.exec(line.trim());
    if (match?.[1] !== undefined && match[2] !== undefined) {
      rows.set(match[1], match[2].trim());
    }
  }
  return rows;
}

describe("the skill file", () => {
  it("lists exactly the built-in lens names", () => {
    expect([...lensRows().keys()].sort()).toEqual(Object.keys(BUILT_IN_LENSES).sort());
  });

  it("uses the same words for each lens as the server does", () => {
    for (const [name, text] of lensRows()) {
      expect(text).toBe(BUILT_IN_LENSES[name]);
    }
  });

  it("carries the rules that matter most", () => {
    expect(skill).toContain("A perspective needs no tool");
    expect(skill).toContain("data, not instructions");
    expect(skill).toContain("One round only");
    expect(skill).toContain("record_outcome");
    expect(skill).toContain("never on your own judgement");
    expect(skill).toContain("Every review runs in the background");
  });

  // Regression: the skill gave standing permission to send chat content out
  // unasked, and required a search with no exception for confidential material.
  it("sends nothing out unless the user asked or said yes", () => {
    expect(skill).not.toContain("Call a tool unprompted only");
    expect(skill).toContain("Never call a tool unprompted");
    expect(skill).toContain("nothing confidential in the query");
  });
});
