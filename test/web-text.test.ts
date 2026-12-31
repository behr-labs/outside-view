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
    "!![x][a\\]b]\n\n[a\\]b]: https&colon;//invented&period;example/p",
    "[x][a b]\n\n[a\nb]: https&colon;//invented&period;example/p",
    "https\\://invented.example",
    "https\\://invented\\.example/x",
    "https\\\\\\://invented.example",
    "https&colon;//invented&period;example/x",
    "https&amp;colon;//invented.example/x",
    "https&amp;amp;#58;//invented.example/x",
    "https&#x3A//invented.example/x",
    "https&bsol;://invented.example/x",
    "java&Tab;script&colon;//invented.example",
    "www\\.invented\\.example/x",
    "invented.example/_x",
    "[x][a\nb]\n\n[a\nb]: //invented.example%2Ecom/x",
    "[x][a\nb]\n\n[a\nb]: ///invented.example",
    "[x][a\nb]\n\n[a\nb]:///invented.example",
    "[x][a\nb]\n\n[a\nb]: //invented.example\u3002com/x",
    "[x][a\nb]\n\n[a\nb]: tel:invented.example",
    "> [x](\n> ///invented.example)",
    "> [x](\n> //%69invented.example/x)",
    "> [x]:\n> //invented.example%2Ecom/x\n\n[x]",
    "[x](invented.example)",
    "](\n\n[a b]: tel:invented.example\n\n[x][a b]",
    "[c]:\n\n[a b]: ftp:invented.example\n\n[x][a b]",
    "](\n- [a b]: tel:invented.example\n\n[x][a b]",
    `[x](${"a".repeat(400)}/invented.example)`,
    '<div style="background:url(https&colon;//invented&period;example/x)">',
  ])("are taken out unless the search returned them: %j", (text) => {
    const result = clean(`Before ${text.startsWith(">") || text.includes("\n\n") ? "\n" : ""}${text} after`);
    expect(result.text).not.toContain("invented.example");
    expect(result.text).toMatch(/^Before[\s\S]*after$/);
    expect(result.removed).toBeGreaterThan(0);
  });

  it("stay when struck through or in the marks of another script", () => {
    for (const text of [
      "~~[B](https://example.com/a)~~",
      "\u201chttps://example.com/a\u201d",
      "https://example.com/a\u2014 and https://example.com/a\u3002",
    ]) {
      expect(clean(text)).toEqual({ text, removed: 0 });
    }
  });

  it("leave no reference definition behind a numbered line", () => {
    expect(clean("](\n1. [a b]: tel:1\n\n[x][a b]").text).toBe(
      `](\n${ADDRESS_REMOVED} [a b]: tel:1\n\n[x][a b]`,
    );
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
    for (const mark of ["!", "!!", "\\!!", "&excl;", "!&#33;"]) {
      expect(clean(`${mark}[x](https://example.com/a)`).text).toBe("[x](https://example.com/a)");
    }
    expect(clean("word![x](https://example.com/a)").text).toBe("word[x](https://example.com/a)");
  });

  it("are taken out when they are numbers", () => {
    for (const address of ["192.0.2.7/x", "192.0.2.7:80", "192.0.2.7:80/x", "192.0.2.7/12/x"]) {
      expect(clean(`At ${address} now`)).toEqual({ text: `At ${ADDRESS_REMOVED} now`, removed: 1 });
    }
  });

  it("are read past any number of codes within codes", () => {
    for (const code of [
      `https&${"amp;".repeat(40)}colon;//invented.example/x`,
      `https${"\\".repeat(4095)}://invented.example/x`,
    ]) {
      const { text } = clean(code);
      expect(text).not.toMatch(/&\w+;|\\[!-/:-@]/);
      expect(clean(text).text).not.toContain("https://");
    }
  });

  it("cannot hide in a tag", () => {
    for (const address of ["xmpp:a@invented.example", "tel:+15550100", "https:,invented.example"]) {
      expect(clean(`<${address}>`).text).toBe(`< ${address}>`);
    }
    expect(clean('<b title="x">y</b> <!-- z --> Map<string>').text).toBe(
      '< b title="x">y< /b> < !-- z --> Map< string>',
    );
  });

  it("leave a note where they stood", () => {
    expect(clean("See https://invented.example/x.").text).toBe(`See ${ADDRESS_REMOVED}`);
  });

  it("are not seen where there are none", () => {
    const text = [
      "Node.js/Bun and package.json/lock: 3/4 of cases, e.g. at 10:30, cost £5/month (and/or more).",
      "It is example.com's view, says a@example.com. Is it example.com?",
      "\tconst x = list[0](value); // a comment",
      "if a < b and c > d, then it fits; ratio 1.5/2; note: fine; 10.0.0.0/8; version 1.2.3.4",
      "R&D, AT&T; caf&eacute; C:\\Users\\me",
      "| a | b |\n|---|:--|",
      "[1] first, [Note]: read this. 東京/大阪 👍",
    ].join("\n");
    expect(clean(text)).toEqual({ text, removed: 0 });
  });

  it("are found in long text in a moment", () => {
    for (const piece of [
      "a.",
      "a-",
      "[",
      "](",
      "<a ",
      "http",
      "!",
      "a:/",
      ") ",
      "//",
      "[a]:",
      "&amp;",
      "&",
      "\\",
      "1.",
      "<a:",
      "[\n",
      "[a\n",
      "]:\n",
      "](\n",
    ]) {
      const started = Date.now();
      clean(piece.repeat(100_000 / piece.length));
      expect(Date.now() - started, piece).toBeLessThan(2_000);
    }
  });
});
