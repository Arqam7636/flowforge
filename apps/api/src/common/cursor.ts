import { problems } from './problem.js';

/**
 * Opaque keyset-pagination cursor: base64url(JSON [sortValue, id]). Cursors are not signed;
 * they only select a position inside data the caller is already authorized to list, and
 * malformed values are rejected with 400.
 */
export type CursorValue = string | number;

export function encodeCursor(sortValue: CursorValue, id: string): string {
  return Buffer.from(JSON.stringify([sortValue, id]), 'utf8').toString('base64url');
}

export function decodeCursor(
  cursor: string | undefined,
): { sortValue: CursorValue; id: string } | null {
  if (!cursor) return null;
  try {
    const parsed: unknown = JSON.parse(Buffer.from(cursor, 'base64url').toString('utf8'));
    if (
      Array.isArray(parsed) &&
      parsed.length === 2 &&
      (typeof parsed[0] === 'string' || typeof parsed[0] === 'number') &&
      typeof parsed[1] === 'string' &&
      /^[0-9a-f-]{36}$/i.test(parsed[1])
    ) {
      return { sortValue: parsed[0], id: parsed[1] };
    }
  } catch {
    // fall through
  }
  throw problems.badRequest('Invalid pagination cursor.');
}

/** Escapes LIKE/ILIKE wildcards so user search text is matched literally. */
export const escapeLike = (s: string): string => s.replace(/[\\%_]/g, (c) => `\\${c}`);
