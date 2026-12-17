// ============================================================================
// Pagination cursors
// ============================================================================
//
// List endpoints return `next_page_token`; the client sends it back as
// `page_token`. The token is an opaque base64url payload carrying the sort key
// of the last row on the page plus its primary key, so paging is keyset-based:
// rows are never skipped or repeated when several share a timestamp, and no
// OFFSET has to walk past rows already returned.

export interface PageCursor {
  /** Sort key of the last row on the page (epoch ms). */
  key: number;
  /** Primary key of that row, used to break ties on equal sort keys. */
  id: string;
}

function toBase64(bytes: Uint8Array): string {
  let binary = '';
  for (const byte of bytes) binary += String.fromCharCode(byte);
  return btoa(binary);
}

function fromBase64(value: string): Uint8Array {
  const binary = atob(value);
  const bytes = new Uint8Array(binary.length);
  for (let i = 0; i < binary.length; i++) bytes[i] = binary.charCodeAt(i);
  return bytes;
}

export function encodePageToken(cursor: PageCursor): string {
  return toBase64(new TextEncoder().encode(JSON.stringify(cursor)));
}

/** Returns null for anything this build would not have produced. */
export function decodePageToken(token: string): PageCursor | null {
  try {
    const parsed: unknown = JSON.parse(new TextDecoder().decode(fromBase64(token)));
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return null;
    const { key, id } = parsed as { key?: unknown; id?: unknown };
    if (typeof key !== 'number' || !Number.isFinite(key)) return null;
    if (typeof id !== 'string' || id.length === 0) return null;
    return { key, id };
  } catch {
    return null;
  }
}

/**
 * Read the cursor a client sent. `invalid` is true for a malformed token, which
 * the route answers with a 400 instead of silently starting from page one.
 */
export function pageCursorFrom(pageToken?: string): { cursor?: PageCursor; invalid: boolean } {
  if (!pageToken) return { invalid: false };
  const cursor = decodePageToken(pageToken);
  return cursor ? { cursor, invalid: false } : { invalid: true };
}
