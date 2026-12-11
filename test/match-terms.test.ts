import { describe, expect, it } from "vitest";
import { compileTerms, findMatches, scannableText } from "../scripts/lib/match-terms.ts";

// Invented terms: one short (whole-word rule) and two long (substring rule).
const terms = compileTerms(["# a comment", "", "QZX", "wombat", "blue 42"]);

describe("private-terms matching", () => {
  it("skips blank lines and comments", () => {
    expect(terms.map((term) => term.line)).toEqual([3, 4, 5]);
  });

  it("matches a short term only as a whole word", () => {
    expect(findMatches("the QZX report", terms)).toEqual([{ textLine: 1, termLine: 3 }]);
    expect(findMatches("path/qzx-notes.md", terms)).toHaveLength(1);
    expect(findMatches("preqzxfix and QZX9", terms)).toEqual([]);
  });

  it("matches a longer term anywhere, including inside words", () => {
    expect(findMatches("superWOMBATs", terms)).toEqual([{ textLine: 1, termLine: 4 }]);
    expect(findMatches("see Blue 42 plan", terms)).toEqual([{ textLine: 1, termLine: 5 }]);
  });

  it("is case-insensitive and reports the text line", () => {
    expect(findMatches("clean\nWoMbAt here", terms)).toEqual([{ textLine: 2, termLine: 4 }]);
  });

  it("treats regular-expression characters in a term literally", () => {
    const literal = compileTerms(["a.b+c"]);
    expect(findMatches("xa.b+cx", literal)).toHaveLength(1);
    expect(findMatches("aXb+c", literal)).toEqual([]);
  });

  it("finds nothing when there are no terms", () => {
    expect(findMatches("anything at all", [])).toEqual([]);
  });
});

describe("the text scanned in a file", () => {
  const bytes = (...values: number[]) => new Uint8Array(values);
  const ascii = (text: string) => [...text].map((char) => char.charCodeAt(0));

  it("is the file's text for an ordinary file", () => {
    expect(scannableText(new TextEncoder().encode("first\nwombat café\n"))).toBe("first\nwombat café\n");
  });

  it("still shows a term in a file that holds NUL bytes", () => {
    const file = bytes(0x89, 0x50, 0x4e, 0x47, 0, 0, 0, 13, ...ascii("Author\0A Wombat"), 0, 0xff, 0xfe);
    expect(findMatches(scannableText(file), terms).map((match) => match.termLine)).toEqual([4]);
  });

  it("still shows a term stored two bytes to a letter, in either byte order", () => {
    const little = bytes(0xff, 0xfe, ...ascii("wombat\n").flatMap((code) => [code, 0]));
    const big = bytes(0xfe, 0xff, ...ascii("wombat\n").flatMap((code) => [0, code]));
    for (const file of [little, big]) {
      expect(findMatches(scannableText(file), terms)).toHaveLength(1);
    }
  });

  it("matches nothing in bytes that spell no term", () => {
    expect(findMatches(scannableText(bytes(0xff, 0xd8, 0xff, 0xe0, 0, 16, 0x4a, 0x46)), terms)).toEqual([]);
  });
});
