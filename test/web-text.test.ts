import { describe, expect, it } from "vitest";
import { ADDRESS_REMOVED, linkedText } from "../src/tools/web-text.ts";

// Invented addresses throughout.
const SOURCES = new Set(["https://example.com/a", "https://example.com/wiki/B_(c)", "http://example.org/"]);
const clean = (text: string) => linkedText(text, SOURCES);

describe("addresses in text written after a search", () => {
  it.each([
    "https://invented.example/x?q=1",
    "HTTPS://INVENTED.example",
    "https:/invented.example/x",
    "https:invented.example",
    "https:\\\\invented.example/x",
    "ht\u200btps://invented.example",
    "https://inv\u{e0061}ented.example/x",
    "_https://invented.example/x_",
    "//invented.example/x",
    "www.invented.example",
    "_www.invented.example_",
    "invented.example/x?q=1",
    "invented.example:8080",
    "invented.example?q=1",
    "ftp://invented.example/x",
    "someapp://invented.example/x",
    "mailto:a@invented.example",
    "javascript:invented.example",
    "data:text/html,invented.example",
    "https://example.com/a?q=invented.example",
    "https://example.com/a#invented.example",
    "https://invented.example@example.com/b",
    "https://example.com/a)https://invented.example",
    "![x](https://invented.example/x.png)",
    "![x](<https://invented.example/x y.png>)",
    '[x](https://invented.example/x "title")',
    "[x](\n//invented.example/x)",
    "[x](https&#58;//invented.example/x)",
    "[x](/\\invented.example/x)",
    "[x][1]\n\n[1]: https&colon;//invented.example/x",
    "> [1]: https&colon;//invented.example/x",
    "<https://invented.example/x>",
    '<img src="https&#58;//invented.example/x">',
    "<img/src=https&#58;//invented.example/x>",
    "<a href='https&colon;//invented.example'>x</a>",
  ])("are taken out unless the search returned them: %j", (text) => {
    const result = clean(`Before ${text.startsWith(">") || text.includes("\n\n") ? "\n" : ""}${text} after`);
    expect(result.text).not.toContain("invented.example");
    expect(result.text).toMatch(/^Before[\s\S]*after$/);
    expect(result.removed).toBeGreaterThan(0);
  });

  it("stay when the search returned them, as it returned them", () => {
    const text =
      "See https://example.com/a, [B](https://example.com/wiki/B_(c)) and (http://example.org). example.com/a too.";
    expect(clean(text)).toEqual({
      text: "See https://example.com/a, [B](https://example.com/wiki/B_(c)) and (http://example.org/). https://example.com/a too.",
      removed: 0,
    });
    expect(clean("https://user:pass@example.com/a").text).toBe("https://example.com/a");
  });

  it("are never a picture, even when the search returned them", () => {
    expect(clean("![x](https://example.com/a)").text).toBe("[x](https://example.com/a)");
  });

  it("leave a note where they stood", () => {
    expect(clean("See https://invented.example/x.").text).toBe(`See ${ADDRESS_REMOVED}`);
  });

  it("are not seen where there are none", () => {
    const text = [
      "Node.js/Bun and package.json/lock: 3/4 of cases, e.g. at 10:30, cost £5/month (and/or more).",
      "It is example.com's view, says a@example.com. Is it example.com?",
      "\tconst x = list[0](value); // a comment",
      "if a <b and c> d, then vec![1, 2] <T> fits; ratio 1.5/2; note: fine",
      "| a | b |\n|---|:--|",
      "[1] first, [Note]: read this. 東京/大阪 👍",
    ].join("\n");
    expect(clean(text)).toEqual({ text, removed: 0 });
  });

  it("are found in long text in a moment", () => {
    for (const piece of ["a.", "a-", "[", "](", "<a ", "http", "!", "a:/", ") ", "//", "[a]:"]) {
      const started = Date.now();
      clean(piece.repeat(100_000 / piece.length));
      expect(Date.now() - started, piece).toBeLessThan(2_000);
    }
  });
});
