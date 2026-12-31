// The addresses in text that was written after a web search.
//
// Such text may point only at pages the search returned. `linkedText` writes
// each of those out as the search gave it and takes every other address out,
// in whatever form it is written: plain, a Markdown link, picture or
// reference, or an HTML tag. A picture is turned into a plain link, so that
// nothing in a result is loaded without a click.
//
// It works on text, not on a parsed document, and leans to taking out too
// much. A bare site name with nothing after it ("example.com") is kept: it is
// how prose names a source.

import { sourceUrl, withoutHiddenCharacters } from "../openrouter/client.ts";

export const ADDRESS_REMOVED = "(address removed)";

// Tags that can load or point at something, and the start of one that is never closed.
const TAG_NAMES =
  "(?:a|area|audio|base|body|button|embed|form|frame|iframe|image|img|input|link|math|meta|object|picture|script|source|style|svg|table|td|track|use|video)";
const TAGS = new RegExp(`</?${TAG_NAMES}(?=[\\s/>])[^>]{0,4000}>`, "gi");
const OPEN_TAG = new RegExp(`<(?=/?${TAG_NAMES}(?:[\\s/]|$))`, "gi");
// The "!" that makes a Markdown link a picture.
const PICTURE = /(?<!\w)!(?=\[)/g;
// The target of a Markdown link, and of a reference definition. A target with none of the characters in
// LEADS_SOMEWHERE leads nowhere, so `list[0](value)` in a piece of code stays as it is.
const TARGET = /(\]\(\s*|^[ \t>*+\d.)-]*\[[^\]\n]+\]:\s*)(<[^>\n]*>?|[^\s<>]+)/gm;
const LEADS_SOMEWHERE = /[:/\\&%]/;
// Whatever follows the start of an address, up to a character that ends one.
const REST = '[^\\s<>"`]*';
// Every start is tried at every letter, without asking what stands before it, so that an underscore or a word
// run into an address does not hide it. The counts keep the work in step with the length of the text.
const ADDRESS = new RegExp(
  [
    // A scheme and a slash, and the schemes that need no slash.
    `[a-z][a-z0-9+.-]{0,30}:[\\\\/]+${REST}`,
    `(?:https?|mailto|javascript|vbscript):(?=[^\\s"'\`,;)])${REST}`,
    `(?<![a-z0-9])data:(?=[a-z]+/[a-z])${REST}`,
    // "//host" and "www.host".
    `(?<![:\\w\\\\/])[\\\\/]{2}(?=[^\\s\\\\/]*(?:[.\\]]|:\\d))${REST}`,
    `www\\.(?=[^\\s.])${REST}`,
    // A site name with a port, path, query or fragment behind it. Common file names are not site names.
    "(?<![\\p{L}\\p{N}])(?:[\\p{L}\\p{N}][\\p{L}\\p{N}-]{0,62}\\.){1,8}" +
      "(?!(?:js|ts|jsx|tsx|mjs|json|css|html|txt|yml|yaml|xml|csv|pdf|toml|exe)(?![\\p{L}\\p{N}-]))" +
      `(?:xn--[a-z0-9-]{1,59}|\\p{L}{2,24})(?:[/?#](?=[^\\s.,;:!?)\\]}'"*_])|:\\d)${REST}`,
  ].join("|"),
  "giu",
);
const HAS_SCHEME = /^[a-z][a-z0-9+.-]*:(?!\d)/i;

const TRAILING = /[.,;:!?)\]}'*_|]$/;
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

  const cleaned = withoutHiddenCharacters(text)
    .replace(TAGS, () => {
      removed += 1;
      return " ";
    })
    .replace(OPEN_TAG, "< ")
    .replace(PICTURE, "")
    .replace(TARGET, (whole, opening: string, target: string) =>
      LEADS_SOMEWHERE.test(target) ? opening + settle(target.replace(/^<|>$/g, "")) : whole,
    )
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
