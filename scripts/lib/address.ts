// The deployment's own address, for an account with a domain in Cloudflare. It
// is read from a private file, because an address must stay out of tracked
// files. Without the file the Worker is served from workers.dev.

const LABEL = /^[a-z0-9]([a-z0-9-]{0,61}[a-z0-9])?$/;

/** The hostname in the text of an address file. Throws an Error that says what is wrong with it. */
export function parseAddress(raw: string): string {
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch {
    throw new Error("it is not valid JSON");
  }
  if (typeof parsed !== "object" || parsed === null || Array.isArray(parsed)) {
    throw new Error("it must be a JSON object");
  }
  const { hostname, ...others } = parsed as Record<string, unknown>;
  if (Object.keys(others).length > 0) {
    throw new Error('it may hold "hostname" and nothing else');
  }
  if (typeof hostname !== "string") {
    throw new Error('it must hold "hostname", a text');
  }
  const labels = hostname.split(".");
  if (hostname.length > 253 || labels.length < 2 || !labels.every((label) => LABEL.test(label))) {
    throw new Error("the hostname must be a plain name in lower case, with no https:// and no path");
  }
  if (hostname.endsWith(".workers.dev")) {
    throw new Error("a workers.dev address needs no file: remove it");
  }
  return hostname;
}

/** What `wrangler deploy` is given to serve the Worker from `hostname` alone. */
export function addressArguments(hostname: string | undefined): readonly string[] {
  return hostname === undefined ? [] : ["--domain", hostname];
}
