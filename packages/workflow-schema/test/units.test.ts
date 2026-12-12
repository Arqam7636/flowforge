import { describe, expect, it } from 'vitest';
import {
  canonicalJson,
  computeAncestors,
  isValidTimezone,
  parseTemplate,
  topologicalSort,
  validateCron,
  validateWorkflow,
} from '../src/index.js';

describe('topologicalSort', () => {
  it('orders deterministically by node id among ready nodes', () => {
    const order = topologicalSort(
      ['t', 'c', 'a', 'b', 'm'],
      [
        { source: 't', target: 'c' },
        { source: 't', target: 'a' },
        { source: 't', target: 'b' },
        { source: 'a', target: 'm' },
        { source: 'c', target: 'm' },
      ],
    );
    expect(order).toEqual(['t', 'a', 'b', 'c', 'm']);
  });

  it('returns null for cycles', () => {
    expect(
      topologicalSort(
        ['a', 'b'],
        [
          { source: 'a', target: 'b' },
          { source: 'b', target: 'a' },
        ],
      ),
    ).toBeNull();
  });

  it('computes transitive ancestors', () => {
    const edges = [
      { source: 't', target: 'a' },
      { source: 'a', target: 'b' },
      { source: 't', target: 'c' },
    ];
    const anc = computeAncestors(topologicalSort(['t', 'a', 'b', 'c'], edges)!, edges);
    expect([...anc.get('b')!].sort()).toEqual(['a', 't']);
    expect([...anc.get('c')!]).toEqual(['t']);
  });
});

describe('validateCron', () => {
  it.each(['* * * * *', '*/5 * * * *', '0 9-17/2 * * 1-5', '0,30 0 1,15 1-12 0', '59 23 31 12 6'])(
    'accepts %s',
    (c) => expect(validateCron(c)).toBeNull(),
  );
  it.each([
    '* * * *',
    '0 0 * * * *',
    '60 * * * *',
    '* 24 * * *',
    '* * 0 * *',
    '* * * 13 *',
    '* * * * 7',
    '5-1 * * * *',
    '*/0 * * * *',
    'MON * * * *',
    '@daily',
    '? * * * *',
  ])('rejects %s', (c) => expect(validateCron(c)).not.toBeNull());
});

describe('timezones', () => {
  it('knows canonical IANA zones and UTC', () => {
    expect(isValidTimezone('UTC')).toBe(true);
    expect(isValidTimezone('America/New_York')).toBe(true);
    expect(isValidTimezone('america/new_york')).toBe(false);
  });
});

describe('parseTemplate', () => {
  it('splits text and placeholders and keeps typed defaults', () => {
    const parts = parseTemplate('a {{ $trigger.body.x ?? {"k": "}}"} }} b');
    expect(parts).toHaveLength(3);
    expect(parts[1]).toMatchObject({
      kind: 'placeholder',
      placeholder: { hasDefault: true, defaultValue: { k: '}}' } },
    });
  });
});

describe('canonicalJson', () => {
  it('sorts keys recursively and drops undefined', () => {
    expect(canonicalJson({ b: 1, a: { d: [1, { z: 1, y: 2 }], c: undefined } })).toBe(
      '{"a":{"d":[1,{"y":2,"z":1}]},"b":1}',
    );
  });
});

describe('validateWorkflow limits', () => {
  it('reports TOO_MANY_NODES against configured limits', () => {
    const nodes = [
      { id: 'trigger', type: 'manual_trigger', typeVersion: 1, config: {} },
      ...Array.from({ length: 3 }, (_, i) => ({
        id: `n${i}`,
        type: 'log',
        typeVersion: 1,
        config: { message: 'x' },
      })),
    ];
    const edges = nodes.slice(1).map((n, i) => ({
      id: `e${i}`,
      source: 'trigger',
      target: n.id,
      sourceHandle: 'out',
      targetHandle: 'in',
    }));
    const result = validateWorkflow(
      { schemaVersion: 1, nodes, edges },
      { maxNodes: 2, maxEdges: 2 },
    );
    expect(result.errors.map((e) => e.code).sort()).toEqual(['TOO_MANY_EDGES', 'TOO_MANY_NODES']);
  });
});
