import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { analyzeExpression, validateWorkflow } from '../src/index.js';

const fixtures = join(import.meta.dirname, '../../../tests/fixtures');
const load = <T>(p: string): T => JSON.parse(readFileSync(join(fixtures, p), 'utf8')) as T;

describe('workflow fixtures (cross-language contract)', () => {
  const valid = load<Array<{ description: string; definition: unknown }>>('workflows/valid.json');
  const invalid =
    load<Array<{ description: string; definition: unknown; expectedErrors: string[] }>>(
      'workflows/invalid.json',
    );

  it.each(valid.map((f) => [f.description, f.definition]))('accepts: %s', (_d, definition) => {
    const result = validateWorkflow(definition);
    expect(result.errors).toEqual([]);
    expect(result.valid).toBe(true);
  });

  it.each(invalid.map((f) => [f.description, f.definition, f.expectedErrors] as const))(
    'rejects: %s',
    (_d, definition, expected) => {
      const result = validateWorkflow(definition);
      expect(result.valid).toBe(false);
      expect([...new Set(result.errors.map((e) => e.code))].sort()).toEqual(
        [...new Set(expected)].sort(),
      );
      for (const e of result.errors) expect(e.message.length).toBeGreaterThan(0);
    },
  );
});

describe('expression parse fixtures', () => {
  const cases =
    load<Array<{ expression: string; valid: boolean; references?: string[] }>>(
      'expressions/parse.json',
    );
  it.each(cases.map((c) => [c.expression, c] as const))('%s', (_e, c) => {
    const analysis = analyzeExpression(c.expression);
    expect(analysis.issues.length === 0).toBe(c.valid);
    if (c.valid) expect(analysis.references.map((r) => r.reference.text)).toEqual(c.references);
  });
});
