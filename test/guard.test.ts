import { describe, expect, it } from "vitest";
import {
  compileDenylist,
  enforceGuards,
  findDenylistHit,
  GuardError,
  shortDenylistEntries,
  totalChars,
} from "../src/guard.ts";

// Invented terms and text throughout.
const options = { maxInputChars: 100, denylist: ["Zebra", "Blue 42"], confirmNonConfidential: false };

/** Names texts given as a list: "input 1", "input 2"... */
function named(texts: (string | undefined)[]): Record<string, string | undefined> {
  return Object.fromEntries(texts.map((text, index) => [`input ${index + 1}`, text]));
}

function refusal(texts: (string | undefined)[], overrides: Partial<typeof options> = {}): GuardError {
  try {
    enforceGuards(named(texts), { ...options, ...overrides });
  } catch (error) {
    expect(error).toBeInstanceOf(GuardError);
    return error as GuardError;
  }
  throw new Error("expected a refusal");
}

describe("input cap", () => {
  it("counts every present input together", () => {
    expect(totalChars(["abc", undefined, "de"])).toBe(5);
  });

  it("allows inputs at the limit and refuses one character more", () => {
    expect(() => enforceGuards(named(["a".repeat(60), "b".repeat(40)]), options)).not.toThrow();
    const error = refusal(["a".repeat(60), "b".repeat(41)]);
    expect(error.code).toBe("input_too_large");
    expect(error.message).toContain("101");
  });

  it("applies even when the call confirms the material is not confidential", () => {
    expect(refusal(["a".repeat(101)], { confirmNonConfidential: true }).code).toBe("input_too_large");
  });
});

describe("confidentiality tripwire", () => {
  it("passes text with no denylist term", () => {
    expect(() => enforceGuards(named(["a plain question", undefined]), options)).not.toThrow();
  });

  it("refuses a match in any input, case-insensitively", () => {
    expect(refusal(["fine", "the ZEBRA plan"]).code).toBe("denylist_match");
    expect(refusal(["about blue  42 now"]).code).toBe("denylist_match");
  });

  it("matches whole words only", () => {
    expect(() => enforceGuards(named(["zebras and prezebra", "blue 420"]), options)).not.toThrow();
    expect(refusal(["(zebra)"]).code).toBe("denylist_match");
  });

  it("lets the call through when it confirms the material is not confidential", () => {
    expect(() =>
      enforceGuards(named(["the zebra plan"]), { ...options, confirmNonConfidential: true }),
    ).not.toThrow();
  });

  it("never names the matched term or echoes the input", () => {
    const error = refusal(["secret words about zebra here"]);
    expect(error.message.toLowerCase()).not.toContain("zebra");
    expect(error.message).not.toContain("secret words");
  });

  // Regression (DB, 10 Dec): the refusal did not say what tripped it, so the
  // user could not tell which word, or which entry, to look at.
  it("says which input, which entry, where and how long, and how many entries matched", () => {
    const denylist = ["Zebra", "Blue 42", "unused"];
    const error = refusal(["fine", "the ZEBRA plan with blue 42"], { denylist });
    expect(error.message).toContain("The input 2 matches entry 1 of");
    expect(error.message).toContain("at character 5, 5 characters long");
    expect(error.message).toContain("1 other entry matches too");
    expect(error.message.toLowerCase()).not.toContain("zebra");
    expect(error.message.toLowerCase()).not.toContain("blue");
  });

  it("reports the earliest match in the first input that has one, and keeps entry numbers as written", () => {
    const hit = findDenylistHit({ question: "nothing here", context: "blue 42 then zebra" }, [
      "",
      "zebra",
      "blue 42",
    ]);
    expect(hit).toEqual({ input: "context", entry: 3, position: 1, length: 7, entriesMatched: 2 });
    expect(findDenylistHit({ question: "nothing here" }, ["zebra"])).toBeNull();
  });

  it("numbers the entries short enough to match ordinary words, without returning them", () => {
    expect(shortDenylistEntries(["Zebra", "abc", " ab ", "Blue 42"])).toEqual([2, 3]);
  });

  it("does nothing with an empty denylist", () => {
    expect(compileDenylist([])).toEqual([]);
    expect(() => enforceGuards(named(["zebra"]), { ...options, denylist: [] })).not.toThrow();
  });

  it("treats regular-expression characters in a term literally", () => {
    const literal = { ...options, denylist: ["a.c"] };
    expect(() => enforceGuards(named(["abc"]), literal)).not.toThrow();
    expect(refusal(["see a.c now"], { denylist: ["a.c"] }).code).toBe("denylist_match");
  });
});
