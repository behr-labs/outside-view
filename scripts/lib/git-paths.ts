// Reads the file names in git's patch output. Pure, so it can be unit tested.
//
// git writes some names in a patch as a C string: in double quotes, with a
// backslash escape for each byte it does not print as it is.

const ESCAPES: Readonly<Record<string, number>> = {
  a: 7,
  b: 8,
  t: 9,
  n: 10,
  v: 11,
  f: 12,
  r: 13,
  '"': 34,
  "\\": 92,
};

const HEADER = /^(?:diff --(?:git|cc|combined) |--- |\+\+\+ |(?:rename|copy) (?:from|to) |Binary files )/;
const QUOTED = /"((?:[^"\\]|\\.)*)"/g;

/** One quoted name as the text it stands for. Bytes that are not UTF-8 become a replacement character. */
function unquote(quoted: string): string {
  const encoder = new TextEncoder();
  const bytes: number[] = [];
  for (const [part, octal, letter] of quoted.matchAll(/\\([0-3][0-7]{2})|\\(.)|[^\\]+/gu)) {
    if (octal !== undefined) {
      bytes.push(Number.parseInt(octal, 8));
    } else if (letter !== undefined) {
      bytes.push(ESCAPES[letter] ?? letter.charCodeAt(0));
    } else {
      bytes.push(...encoder.encode(part));
    }
  }
  return new TextDecoder().decode(new Uint8Array(bytes));
}

/** A line of a patch as it should be read: in a header line, quoted names are written out. Other lines are unchanged. */
export function readablePatchLine(line: string): string {
  return HEADER.test(line) ? line.replace(QUOTED, (_whole, quoted: string) => unquote(quoted)) : line;
}
