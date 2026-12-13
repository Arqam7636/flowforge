/** Formatting helpers for contract responses. */
export const iso = (d: Date): string => d.toISOString();
export const isoOrNull = (d: Date | null | undefined): string | null =>
  d ? d.toISOString() : null;

export function userRef(id: string | null, email: string | null, displayName: string | null) {
  return id && email !== null && displayName !== null ? { id, email, displayName } : null;
}

export function durationMs(start: Date | null, end: Date | null): number | null {
  return start && end ? Math.max(0, end.getTime() - start.getTime()) : null;
}

/** Derives a URL-safe workspace slug base from a display name. */
export function slugify(name: string): string {
  const base = name
    .normalize('NFKD')
    .replace(/[̀-ͯ]/g, '')
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, '-');
  return trimDashes(trimDashes(base).slice(0, 40)) || 'workspace';
}

/** Removes leading/trailing dashes in linear time (avoids a backtracking `-+$` regex). */
function trimDashes(s: string): string {
  let start = 0;
  let end = s.length;
  while (start < end && s[start] === '-') start++;
  while (end > start && s[end - 1] === '-') end--;
  return s.slice(start, end);
}
