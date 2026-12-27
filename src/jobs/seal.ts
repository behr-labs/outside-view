// The ticket for a background job, and the encryption of its result.
//
// A job's result waits in a Durable Object until its caller collects it. It
// is encrypted first, with a key this server does not keep: the key is made
// when the job starts, goes back to the caller inside the ticket, and is held
// only in the memory of the running job. What is stored is ciphertext and a
// check value. Someone who reads the storage, without a ticket, reads no
// content.
//
// Two values are derived from the ticket's key, the job's ID and the caller's
// email address (HKDF-SHA-256): the AES-256-GCM key that seals the result, and a
// check value that is stored so a ticket can be recognised. Because the
// email address goes into the derivation, a ticket presented by another
// signed-in account derives a different check value and is refused. That is
// an access check made by this server, not a second secret: the email address
// is known to others, so the ticket's key is the only secret there is.
// Neither derived value reveals the other or the ticket's key.

const KEY_BYTES = 32;
const IV_BYTES = 12;
const UUID = "[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}";
// "ov1", the job's ID, and 32 bytes of key as unpadded base64url.
const TICKET = new RegExp(`^ov1_(${UUID})_([A-Za-z0-9_-]{43})$`);
const SALT = new TextEncoder().encode("outside-view/job/v1");

export interface Ticket {
  readonly callId: string;
  readonly key: Uint8Array;
}

export interface JobKeys {
  /** Seals and opens the result. Not extractable. */
  readonly seal: CryptoKey;
  /** Stored with the job. Recognises the ticket and the account; opens nothing. */
  readonly verifier: Uint8Array;
}

export function newKey(): Uint8Array {
  return crypto.getRandomValues(new Uint8Array(KEY_BYTES));
}

function toBase64Url(bytes: Uint8Array): string {
  return btoa(String.fromCharCode(...bytes))
    .replaceAll("+", "-")
    .replaceAll("/", "_")
    .replaceAll("=", "");
}

function fromBase64Url(text: string): Uint8Array {
  const binary = atob(text.replaceAll("-", "+").replaceAll("_", "/"));
  return Uint8Array.from(binary, (char) => char.charCodeAt(0));
}

export function encodeTicket(ticket: Ticket): string {
  return `ov1_${ticket.callId}_${toBase64Url(ticket.key)}`;
}

/** Reads a ticket. Null for anything that is not exactly one. */
export function parseTicket(text: string): Ticket | null {
  const match = TICKET.exec(text.trim());
  const [, callId, encoded] = match ?? [];
  if (callId === undefined || encoded === undefined) {
    return null;
  }
  let key: Uint8Array;
  try {
    key = fromBase64Url(encoded);
  } catch {
    return null;
  }
  return key.length === KEY_BYTES ? { callId, key } : null;
}

export async function deriveKeys(key: Uint8Array, callId: string, principal: string): Promise<JobKeys> {
  const base = await crypto.subtle.importKey("raw", key, "HKDF", false, ["deriveKey", "deriveBits"]);
  const params = (purpose: string) => ({
    name: "HKDF",
    hash: "SHA-256",
    salt: SALT,
    info: new TextEncoder().encode(`${purpose}\n${callId}\n${principal}`),
  });
  const [seal, verifier] = await Promise.all([
    crypto.subtle.deriveKey(params("seal"), base, { name: "AES-GCM", length: 256 }, false, [
      "encrypt",
      "decrypt",
    ]),
    crypto.subtle.deriveBits(params("verify"), base, 256),
  ]);
  return { seal, verifier: new Uint8Array(verifier) };
}

/** True when the two check values are the same. Takes the same time whether or not they are. */
export function sameVerifier(a: Uint8Array, b: Uint8Array): boolean {
  return a.byteLength === b.byteLength && crypto.subtle.timingSafeEqual(a, b);
}

/** Encrypts a result for storage: a fresh nonce, then the ciphertext. The job's ID is bound in. */
export async function sealText(keys: JobKeys, callId: string, text: string): Promise<Uint8Array> {
  const iv = crypto.getRandomValues(new Uint8Array(IV_BYTES));
  const sealed = await crypto.subtle.encrypt(
    { name: "AES-GCM", iv, additionalData: new TextEncoder().encode(callId) },
    keys.seal,
    new TextEncoder().encode(text),
  );
  const out = new Uint8Array(IV_BYTES + sealed.byteLength);
  out.set(iv, 0);
  out.set(new Uint8Array(sealed), IV_BYTES);
  return out;
}

/** Decrypts a stored result. Null when the key is wrong or the bytes were changed. */
export async function openText(keys: JobKeys, callId: string, sealed: Uint8Array): Promise<string | null> {
  if (sealed.byteLength <= IV_BYTES) {
    return null;
  }
  try {
    const plain = await crypto.subtle.decrypt(
      { name: "AES-GCM", iv: sealed.slice(0, IV_BYTES), additionalData: new TextEncoder().encode(callId) },
      keys.seal,
      sealed.slice(IV_BYTES),
    );
    return new TextDecoder().decode(plain);
  } catch {
    return null;
  }
}
