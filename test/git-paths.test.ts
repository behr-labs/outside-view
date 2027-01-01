import { describe, expect, it } from "vitest";
import { readablePatchLine } from "../scripts/lib/git-paths.ts";
import { compileTerms, findMatches } from "../scripts/lib/match-terms.ts";

// Invented names. The quoted lines are written the way git writes them.
const terms = compileTerms(["Zoë"]);

describe("file names in a patch", () => {
  it.each([
    'diff --git "a/notes-Zo\\303\\253.md" "b/notes-Zo\\303\\253.md"',
    'diff --cc "notes-Zo\\303\\253.md"',
    '--- "a/notes-Zo\\303\\253.md"',
    '+++ "b/notes-Zo\\303\\253.md"',
    'rename from "notes-Zo\\303\\253.md"',
    'copy to "notes-Zo\\303\\253.md"',
    'Binary files /dev/null and "b/Zo\\303\\253.png" differ',
  ])("are read as they are on disk: %s", (line) => {
    expect(findMatches(readablePatchLine(line), terms)).toHaveLength(1);
  });

  it("keep letters next to other escaped characters", () => {
    expect(readablePatchLine('+++ "b/a\\tb \\"Zoë\\" \\\\ \\303\\251.md"')).toBe('+++ b/a\tb "Zoë" \\ é.md');
  });

  it("are read in header lines only", () => {
    const content = '+const name = "Zo\\303\\253";';
    expect(readablePatchLine(content)).toBe(content);
    expect(readablePatchLine("+++ b/plain.md")).toBe("+++ b/plain.md");
  });
});

describe("accented letters", () => {
  it("match in either stored form", () => {
    expect(findMatches("notes for Zoe\u0308", terms)).toHaveLength(1);
    expect(findMatches("notes for Zoë", compileTerms(["Zoe\u0308"]))).toHaveLength(1);
  });

  it("do not hide a term written without the accent", () => {
    expect(findMatches("notes for Zoe\u0308", compileTerms(["Zoe"]))).toHaveLength(1);
    expect(findMatches("myZoe\u0308notes", compileTerms(["Zoe\u0308"]))).toHaveLength(1);
  });
});
