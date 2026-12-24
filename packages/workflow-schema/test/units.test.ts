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

describe('isEmailAddress', () => {
  // The previous (backtracking) pattern; the new linear implementation must agree with it exactly,
  // because the Go validator implements the same rule and the golden fixtures require parity.
  const LEGACY = /^[^\s@<>(),;:"]+@[^\s@<>(),;:"]+\.[^\s@<>(),;:"]+$/;
  it('matches the legacy pattern on generated inputs', async () => {
    const { isEmailAddress } = await import('../src/validate.js');
    const alphabet = ['a', 'b', '.', '@', ' ', '<', '"', '-', '1'];
    let seed = 42;
    const rand = () => (seed = (seed * 1103515245 + 12345) % 2 ** 31) / 2 ** 31;
    for (let i = 0; i < 20000; i++) {
      const len = 1 + Math.floor(rand() * 12);
      const s = Array.from(
        { length: len },
        () => alphabet[Math.floor(rand() * alphabet.length)],
      ).join('');
      expect(isEmailAddress(s), JSON.stringify(s)).toBe(LEGACY.test(s));
    }
    for (const s of ['a@b.c', 'a@b.c.', 'a@.b.c', 'a@b.', 'a@.b', '@b.c', 'a@@b.c', 'a b@c.d'])
      expect(isEmailAddress(s), s).toBe(LEGACY.test(s));
  });

  it('runs in linear time on adversarial input', async () => {
    const { isEmailAddress } = await import('../src/validate.js');
    const evil = 'a@' + '.'.repeat(200_000) + '@';
    const started = performance.now();
    expect(isEmailAddress(evil)).toBe(false);
    expect(performance.now() - started).toBeLessThan(200);
  });
});

describe('validateWorkflow node config lookup', () => {
  const build = (type: string, typeVersion: unknown) => ({
    schemaVersion: 1,
    nodes: [
      { id: 'trigger', type: 'manual_trigger', typeVersion: 1, config: {} },
      { id: 'n', type, typeVersion, config: { message: 'x' } },
    ],
    edges: [{ id: 'e', source: 'trigger', target: 'n', sourceHandle: 'out', targetHandle: 'in' }],
  });

  // Type names that would resolve to prototype members on a plain object must be rejected, never
  // treated as a known node type (defence in depth for the validator lookup).
  it.each(['__proto__', 'constructor', 'toString', 'hasOwnProperty', 'workflow'])(
    'rejects prototype-named node type %s',
    (type) => {
      const result = validateWorkflow(build(type, 1));
      expect(result.valid).toBe(false);
      // Rejected either by the document schema or by the registry check, never as valid config.
      const codes = result.errors.map((e) => e.code);
      expect(codes.some((c) => c === 'SCHEMA_VIOLATION' || c === 'UNKNOWN_NODE_TYPE')).toBe(true);
    },
  );

  it('rejects an unsupported version of a known node type', () => {
    const result = validateWorkflow(build('log', 999));
    expect(result.valid).toBe(false);
    expect(result.errors.map((e) => e.code)).toContain('UNSUPPORTED_NODE_VERSION');
  });

  it('still validates a supported node config', () => {
    expect(validateWorkflow(build('log', 1)).errors).toEqual([]);
  });
});
