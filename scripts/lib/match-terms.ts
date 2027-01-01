// Pure matching logic for the private-terms scan. No I/O, so it can be unit tested.
//
// Rules: matching is case-insensitive. A term of three characters or fewer must
// stand alone as a word (so a short term never fires inside a longer word). A
// longer term matches anywhere, including inside other words. An accented letter
// matches however it is stored, as one character or as a letter and its accent.

export interface Term {
  /** 1-based line number of the term in the terms file. */
  readonly line: number;
  /** The term as it is written, tested on the text as it is stored. */
  readonly pattern: RegExp;
  /** The term with each accented letter as one character, tested on the text in that same form. */
  readonly composed: RegExp;
}

export interface Match {
  /** 1-based line number in the scanned text. */
  readonly textLine: number;
  /** 1-based line number of the matching term in the terms file. */
  readonly termLine: number;
}

const SHORT_TERM_MAX = 3;

function escapeRegExp(text: string): string {
  return text.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

function patternFor(text: string): RegExp {
  const body = escapeRegExp(text);
  const source = text.length <= SHORT_TERM_MAX ? `(?<![A-Za-z0-9])${body}(?![A-Za-z0-9])` : body;
  return new RegExp(source, "i");
}

/** Turns the lines of a terms file into matchers. Blank lines and # comments are skipped. */
export function compileTerms(lines: readonly string[]): Term[] {
  const terms: Term[] = [];
  lines.forEach((raw, index) => {
    const text = raw.trim();
    if (text === "" || text.startsWith("#")) {
      return;
    }
    terms.push({ line: index + 1, pattern: patternFor(text), composed: patternFor(text.normalize("NFC")) });
  });
  return terms;
}

/** Returns one match per (text line, term) pair that hits. */
export function findMatches(text: string, terms: readonly Term[]): Match[] {
  const matches: Match[] = [];
  if (terms.length === 0) {
    return matches;
  }
  text.split("\n").forEach((line, index) => {
    const composed = line.normalize("NFC");
    for (const term of terms) {
      // Both forms, because composing alone would hide a plain letter that has a separate accent after it.
      if (term.pattern.test(line) || term.composed.test(composed)) {
        matches.push({ textLine: index + 1, termLine: term.line });
      }
    }
  });
  return matches;
}

/**
 * The text of a file's bytes, for scanning. Every file is scanned, whatever it holds: a term can
 * sit in an image's metadata, an archive's file names or a text file in a two-byte encoding. NUL
 * bytes are dropped, so plain letters stored two bytes each read as the words they spell. Bytes
 * that are not valid UTF-8 become a replacement character and match nothing.
 */
export function scannableText(bytes: Uint8Array): string {
  return new TextDecoder().decode(bytes).replaceAll("\0", "");
}
