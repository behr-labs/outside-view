// The addresses in text that was written after a web search.
//
// Such text may point only at pages the search returned. `linkedText` writes
// each of those out as the search gave it and takes every other address out,
// in whatever form it is written: plain, a Markdown link, picture or
// reference, or an HTML tag. A picture is turned into a plain link, so that
// nothing in a result is loaded without a click.
//
// It works on text, not on a parsed document, and leans to taking out too
// much. The text is first written as a reader would see it (`asRead`), so that
// an address is matched in one form only. A bare site name with nothing after it ("example.com") is kept: it is
// how prose names a source. So is a plain email address, which shows where it leads.

import { sourceUrl, withoutHiddenCharacters } from "../openrouter/client.ts";

export const ADDRESS_REMOVED = "(address removed)";

// Tags that can load or point at something, and the start of one that is never closed.
const TAG_NAMES =
  "(?:a|area|audio|base|body|button|embed|form|frame|iframe|image|img|input|link|math|meta|object|picture|script|source|style|svg|table|td|track|use|video)";
const TAGS = new RegExp(`</?${TAG_NAMES}(?=[\\s/>])[^>]{0,4000}>`, "gi");
// The start of any other tag, comment or declaration. `<https://...>` is not one: it is an address in brackets.
const OPEN_TAG = /<(?=[/!?a-z])(?!https?:\/\/[^\s<>]*>)/gi;
// Every "!" that makes a Markdown link a picture.
const PICTURE = /(?<!!)!+(?=\[)/g;
// The target of a Markdown link, and of a reference definition, on the same line or a later one. Only a target
// that leads somewhere is matched (one of these characters near its start, or a great length), so that
// `list[0](value)` in a piece of code stays as it is and no other target is passed over on its account.
const LEADS = "[.:@/\\\\&%]";
const TARGET = new RegExp(
  `(\\]\\([\\s>]*|^[ \\t>*+\\d.)-]*\\[[^\\]]{1,1000}\\]:[\\s>]*)` +
    `(?=<[^>\\n]{0,300}${LEADS}|<[^>\\n]{301}|[^\\s<>]{0,300}${LEADS}|[^\\s<>]{301})(<[^>\\n]*>?|[^\\s<>]+)`,
  "gm",
);
// Whatever follows the start of an address, up to a character that ends one.
const REST = '[^\\s<>"`]*';
// Every start is tried at every letter, without asking what stands before it, so that an underscore or a word
// run into an address does not hide it. The counts keep the work in step with the length of the text.
const ADDRESS = new RegExp(
  [
    // A scheme and a slash (one letter is a disk, not a scheme), and the schemes that need no slash.
    `[a-z][a-z0-9+.-]{1,30}:[\\\\/]+${REST}`,
    `(?:https?|mailto|javascript|vbscript):(?=[^\\s"'\`,;)])${REST}`,
    `(?<![a-z0-9])data:(?=[a-z]+/[a-z])${REST}`,
    // "//host" and "www.host".
    `(?<![\\w\\\\/]|[\\w+.-]:)[\\\\/]{2,}(?=[^\\s\\\\/])${REST}`,
    `www\\.(?=[^\\s.])${REST}`,
    // A site name with a port, path, query or fragment behind it. Common file names are not site names.
    "(?<![\\p{L}\\p{N}])(?:[\\p{L}\\p{N}][\\p{L}\\p{N}-]{0,62}\\.){1,8}" +
      "(?!(?:js|ts|jsx|tsx|mjs|json|css|html|txt|yml|yaml|xml|csv|pdf|toml|exe)(?![\\p{L}\\p{N}-]))" +
      `(?:xn--[a-z0-9-]{1,59}|\\p{L}{2,24})(?:[/?#](?=[^\\s.,;:!?)\\]}'"*])|:\\d)${REST}`,
    // An IPv4 address with a port or a path. "10.0.0.0/8" is a range, not an address of a page.
    `(?<![\\w.])\\d{1,3}(?:\\.\\d{1,3}){3}(?::\\d|/(?!\\d{1,2}(?![\\w/.?#-])))${REST}`,
  ].join("|"),
  "giu",
);
const HAS_SCHEME = /^[a-z][a-z0-9+.-]*:(?!\d)/i;

// The character references that stand for a mark with a meaning in Markdown, HTML or an address.
const REFERENCES: Readonly<Record<string, string>> = {
  Tab: "\t",
  NewLine: "\n",
  nbsp: " ",
  excl: "!",
  quot: '"',
  QUOT: '"',
  num: "#",
  percnt: "%",
  amp: "&",
  AMP: "&",
  apos: "'",
  lpar: "(",
  rpar: ")",
  ast: "*",
  midast: "*",
  plus: "+",
  comma: ",",
  period: ".",
  sol: "/",
  colon: ":",
  semi: ";",
  lt: "<",
  LT: "<",
  equals: "=",
  gt: ">",
  GT: ">",
  quest: "?",
  commat: "@",
  lsqb: "[",
  lbrack: "[",
  bsol: "\\",
  rsqb: "]",
  rbrack: "]",
  lowbar: "_",
  UnderBar: "_",
  grave: "`",
  DiacriticalGrave: "`",
  lcub: "{",
  lbrace: "{",
  verbar: "|",
  vert: "|",
  VerticalLine: "|",
  rcub: "}",
  rbrace: "}",
};
const REFERENCE = /&(?:#x([0-9a-f]{1,8})|#([0-9]{1,8})|([a-z]{2,16})(?=;));?/gi;
const ESCAPE = /\\([!-/:-@[-`{-~])/g;
/** Rounds of decoding. Text that is still changing after them loses the marks that start a code. */
const MAX_ROUNDS = 8;

function character(code: number): string {
  // The rest are no characters. A renderer shows U+FFFD for them.
  return code > 0 && code <= 0x10ffff && !(code >= 0xd800 && code <= 0xdfff)
    ? String.fromCodePoint(code)
    : "\uFFFD";
}

/**
 * The text with its character references and backslash escapes written out and
 * its hidden characters gone. Repeated until nothing changes: what is left
 * holds no code that a renderer would turn into something else.
 */
function asRead(text: string): string {
  let current = text;
  for (let round = 0; round < MAX_ROUNDS; round += 1) {
    const next = withoutHiddenCharacters(
      current
        .replace(REFERENCE, (whole, hex?: string, decimal?: string, name?: string) =>
          name === undefined
            ? character(Number.parseInt(hex ?? decimal ?? "", hex === undefined ? 10 : 16))
            : Object.hasOwn(REFERENCES, name)
              ? (REFERENCES[name] ?? whole)
              : whole,
        )
        .replace(ESCAPE, "$1"),
    );
    if (next === current) {
      return next;
    }
    current = next;
  }
  return current.replace(/[&\\]/g, " ");
}

// What may follow an address in prose: these, and the quotes, dashes and full stops of other scripts.
const TRAILING = /(?:[.,;:!?)\]}'*_|~]|[^\P{P}\0-\x7f])$/u;
const MAX_TRAILING = 8;

export interface LinkedText {
  readonly text: string;
  /** How many addresses were taken out. */
  readonly removed: number;
}

/** `text` with no address in it but those in `urls`, which are as `sourceUrl` returns them. */
export function linkedText(text: string, urls: ReadonlySet<string>): LinkedText {
  let removed = 0;

  // The returned address this is, with the punctuation that followed it, or the note that one was taken out.
  const settle = (raw: string): string => {
    let rest = raw;
    let after = "";
    for (let tries = 0; tries <= MAX_TRAILING; tries += 1) {
      const forms = HAS_SCHEME.test(rest)
        ? [rest]
        : ["https:", "http:"].map((scheme) => `${scheme}//${rest.replace(/^[\\/]+/, "")}`);
      const url = forms.map(sourceUrl).find((form) => form !== null && urls.has(form));
      if (url !== undefined && url !== null) {
        return url + after;
      }
      if (!TRAILING.test(rest)) {
        break;
      }
      after = rest.slice(-1) + after;
      rest = rest.slice(0, -1);
    }
    removed += 1;
    return ADDRESS_REMOVED;
  };

  const cleaned = asRead(text)
    .replace(TAGS, () => {
      removed += 1;
      return " ";
    })
    .replace(OPEN_TAG, "< ")
    .replace(PICTURE, "")
    .replace(TARGET, (_, opening: string, target: string) => opening + settle(target.replace(/^<|>$/g, "")))
    .replace(ADDRESS, settle);
  return { text: cleaned, removed };
}

/** The same for every string in a reply that fitted its shape. */
export function linkedReply<T>(reply: T, urls: ReadonlySet<string>): { reply: T; removed: number } {
  let removed = 0;
  const walk = (value: unknown): unknown => {
    if (typeof value === "string") {
      const result = linkedText(value, urls);
      removed += result.removed;
      return result.text;
    }
    if (Array.isArray(value)) {
      return value.map(walk);
    }
    if (typeof value === "object" && value !== null) {
      return Object.fromEntries(Object.entries(value).map(([key, item]) => [key, walk(item)]));
    }
    return value;
  };
  return { reply: walk(reply) as T, removed };
}
