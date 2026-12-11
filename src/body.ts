// Reading a request body that arrives before anyone has signed in.
//
// A caller who has not signed in decides how large a body is. A body read here
// is refused once it passes its cap, whatever Content-Length says or whether it
// is sent at all, so such a caller cannot make the Worker hold a large body.

/** The body's bytes, or null when it is larger than `maxBytes`. An absent body is empty. */
export async function readCappedBody(request: Request, maxBytes: number): Promise<Uint8Array | null> {
  if (request.body === null) {
    return new Uint8Array();
  }
  if (Number(request.headers.get("content-length") ?? 0) > maxBytes) {
    return null;
  }
  const reader = request.body.getReader();
  const chunks: Uint8Array[] = [];
  let size = 0;
  for (;;) {
    const { done, value } = await reader.read();
    if (done) {
      break;
    }
    size += value.byteLength;
    if (size > maxBytes) {
      await reader.cancel();
      return null;
    }
    chunks.push(value);
  }
  const bytes = new Uint8Array(size);
  let offset = 0;
  for (const chunk of chunks) {
    bytes.set(chunk, offset);
    offset += chunk.byteLength;
  }
  return bytes;
}
