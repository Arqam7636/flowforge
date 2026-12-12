import timezones from '../schema/timezones.json' with { type: 'json' };

/**
 * Strict five-field cron grammar shared with the Go scheduler (which re-validates with the same
 * rules before computing fire times). Supported per field: `*`, `*\/n`, `a`, `a-b`, `a-b/n` and
 * comma-separated lists of those. Names, macros (`@daily`), seconds and `?`/`L`/`W` are rejected
 * to keep both implementations provably identical.
 */
const FIELDS = [
  { name: 'minute', min: 0, max: 59 },
  { name: 'hour', min: 0, max: 23 },
  { name: 'day-of-month', min: 1, max: 31 },
  { name: 'month', min: 1, max: 12 },
  { name: 'day-of-week', min: 0, max: 6 },
] as const;

const ITEM = /^(?:\*(?:\/(\d{1,2}))?|(\d{1,2})(?:-(\d{1,2})(?:\/(\d{1,2}))?)?)$/;

export function validateCron(expression: string): string | null {
  const fields = expression.trim().split(/\s+/);
  if (fields.length !== FIELDS.length) {
    return `cron must have exactly 5 fields (minute hour day-of-month month day-of-week), got ${fields.length}`;
  }
  for (const [i, field] of fields.entries()) {
    const spec = FIELDS[i]!;
    const items = field.split(',');
    if (items.length > 60) return `${spec.name}: too many list items`;
    for (const item of items) {
      const m = ITEM.exec(item);
      if (!m) return `${spec.name}: invalid item "${item}"`;
      const [, starStep, a, b, rangeStep] = m;
      const step = starStep ?? rangeStep;
      if (step !== undefined && (Number(step) < 1 || Number(step) > spec.max)) {
        return `${spec.name}: step ${step} out of range`;
      }
      for (const v of [a, b]) {
        if (v !== undefined && (Number(v) < spec.min || Number(v) > spec.max)) {
          return `${spec.name}: value ${v} outside ${spec.min}-${spec.max}`;
        }
      }
      if (a !== undefined && b !== undefined && Number(a) > Number(b)) {
        return `${spec.name}: range ${a}-${b} is descending`;
      }
    }
  }
  return null;
}

const ZONES = new Set<string>(timezones as string[]);

/** IANA zone names known to the engine's embedded tzdata (schema/timezones.json). */
export function isValidTimezone(tz: string): boolean {
  return ZONES.has(tz);
}
