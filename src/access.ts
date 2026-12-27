// Who is calling.
//
// Cloudflare Access stands in front of this Worker and does the whole sign-in.
// The platform, not the caller, puts what Access established on `ctx.access`:
// the application the request came through and the person who signed in. It is
// never read from a header, because a caller can write any header.
//
// Access is the lock. This is the second check, in case the lock is ever
// taken off, set for another application or given a wider rule: a request is
// served only if it came through the one application named in ACCESS_CONFIG,
// signed in as one of the addresses named there. The person has to be checked
// as well as the application, because Access also passes `ctx.access` on a
// path it leaves public, and with a service token, and then there is nobody.

import type { AccessConfig } from "./config/schema.ts";

/** What this Worker reads of `ctx.access`. */
export interface AccessSession {
  readonly aud?: unknown;
  getIdentity(): Promise<{ readonly email?: unknown } | null | undefined>;
}

export type Refusal = "no_access_session" | "wrong_application" | "no_identity" | "not_allowed";

export type Caller =
  /** The signed-in address, in lower case. */
  { readonly email: string } | { readonly refused: Refusal };

export async function identify(session: AccessSession | undefined, config: AccessConfig): Promise<Caller> {
  if (session === undefined || session === null) {
    return { refused: "no_access_session" };
  }
  if (session.aud !== config.aud) {
    return { refused: "wrong_application" };
  }
  let email: unknown;
  try {
    email = (await session.getIdentity())?.email;
  } catch {
    return { refused: "no_identity" };
  }
  if (typeof email !== "string" || email === "") {
    return { refused: "no_identity" };
  }
  // ASCII only, before the lower-casing: Unicode folds some look-alikes onto plain letters.
  if (!/^[\x21-\x7e]+$/.test(email)) {
    return { refused: "not_allowed" };
  }
  const address = email.toLowerCase();
  return config.allowed_emails.includes(address) ? { email: address } : { refused: "not_allowed" };
}
