import { describe, expect, it } from "vitest";
import { committedLines, type MessageOrigin } from "../scripts/lib/commit-message.ts";
import { compileTerms, findMatches } from "../scripts/lib/match-terms.ts";

// Invented term, messages, names and paths.
const terms = compileTerms(["wombat"]);
const edited: MessageOrigin = { gitEditor: undefined, cleanup: undefined, commentString: undefined };
const notEdited: MessageOrigin = { ...edited, gitEditor: ":" };

// What git writes below a message it opens in the editor. None of it reaches the commit.
const gitNotes = [
  "# Please enter the commit message for your changes. Lines starting",
  "# with '#' will be ignored, and an empty message aborts the commit.",
  "#",
  "# Author:    Wombat Example <wombat@example.invalid>",
  "#",
  "# On branch wombat-fix",
  "# Untracked files:",
  "#\tnotes-wombat.txt",
  "#",
].join("\n");

/** The lines of the scanned text, counted from 1, on which the term is found. */
function hits(message: string, origin: MessageOrigin): number[] {
  return findMatches(committedLines(message, origin), terms).map((match) => match.textLine);
}

describe("commit message lines that can reach the commit", () => {
  it("scans every line when git opened no editor", () => {
    const message = "Fix sign-in\n\n#31: works again for wombat\n# Notes for Wombat\n";
    expect(committedLines(message, notEdited)).toBe(message);
    expect(hits(message, notEdited)).toEqual([3, 4]);
  });

  it("scans every line without an editor whatever the configuration says", () => {
    const message = "Fix sign-in\n# wombat\n; wombat\n";
    for (const cleanup of ["default", "strip", "scissors"]) {
      expect(committedLines(message, { ...notEdited, cleanup })).toBe(message);
    }
    expect(committedLines(message, { ...notEdited, commentString: ";" })).toBe(message);
  });

  it("leaves out git's own notes after an edit in the default and strip modes", () => {
    const message = `Fix sign-in\n\n${gitNotes}\n`;
    for (const cleanup of [undefined, "default", "strip"]) {
      expect(committedLines(message, { ...edited, cleanup })).toBe("Fix sign-in\n\n");
      expect(hits(message, { ...edited, cleanup })).toEqual([]);
    }
    expect(hits(message, { ...edited, gitEditor: "an-editor --wait" })).toEqual([]);
  });

  it("still scans the lines of an edited message that are not comments", () => {
    const message = `Fix sign-in for wombat\n\n #31 wombat, indented\n${gitNotes}\n`;
    expect(hits(message, edited)).toEqual([1, 3]);
  });

  it("scans every line after an edit when the configured mode keeps comment lines", () => {
    const message = `Fix sign-in\n\n${gitNotes}\n`;
    for (const cleanup of ["whitespace", "verbatim", "scissors", "Strip", ""]) {
      expect(committedLines(message, { ...edited, cleanup })).toBe(message);
      expect(hits(message, { ...edited, cleanup })).toEqual([6, 8, 10]);
    }
  });

  it("does not stop at a scissors line", () => {
    const message = "Fix sign-in\n# ------------------------ >8 ------------------------\nwombat below\n";
    expect(hits(message, notEdited)).toEqual([3]);
    expect(hits(message, edited)).toEqual([2]);
    expect(hits(message, { ...edited, cleanup: "scissors" })).toEqual([3]);
  });

  it("uses the configured comment string in place of #", () => {
    const message = "Fix sign-in\n#31 wombat\n; On branch wombat-fix\n";
    expect(committedLines(message, { ...edited, commentString: ";" })).toBe("Fix sign-in\n#31 wombat\n");
    expect(committedLines("//! wombat\n/ wombat\n# wombat\n", { ...edited, commentString: "//" })).toBe(
      "/ wombat\n# wombat\n",
    );
  });

  it("scans every line when the comment string is not known", () => {
    const message = `Fix sign-in\n\n${gitNotes}\nauto wombat\n`;
    for (const commentString of ["auto", "AUTO", ""]) {
      expect(committedLines(message, { ...edited, commentString })).toBe(message);
    }
  });
});
