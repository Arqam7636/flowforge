import { describe, expect, it } from 'vitest';
import { computeEdgeStates } from './edge-states';

const def = {
  nodes: [
    { id: 't', type: 'manual_trigger', typeVersion: 1, config: {} },
    { id: 'c', type: 'condition', typeVersion: 1, config: {} },
    { id: 'a', type: 'log', typeVersion: 1, config: {} },
    { id: 'b', type: 'log', typeVersion: 1, config: {} },
    { id: 'm', type: 'merge', typeVersion: 1, config: {} },
  ],
  edges: [
    { id: 'e1', source: 't', target: 'c', sourceHandle: 'out', targetHandle: 'in' },
    { id: 'e2', source: 'c', target: 'a', sourceHandle: 'true', targetHandle: 'in' },
    { id: 'e3', source: 'c', target: 'b', sourceHandle: 'false', targetHandle: 'in' },
    { id: 'e4', source: 'a', target: 'm', sourceHandle: 'out', targetHandle: 'in' },
    { id: 'e5', source: 'b', target: 'm', sourceHandle: 'out', targetHandle: 'in' },
  ],
};

describe('computeEdgeStates', () => {
  it('activates the selected branch and deactivates the other', () => {
    const s = computeEdgeStates(def, {
      t: { state: 'SUCCEEDED' },
      c: { state: 'SUCCEEDED', output: { result: true } },
      a: { state: 'RUNNING' },
      b: { state: 'SKIPPED' },
    });
    expect(s).toEqual({ e1: 'active', e2: 'running', e3: 'inactive', e5: 'inactive' });
  });

  it('leaves edges unresolved until the condition output is known', () => {
    expect(
      computeEdgeStates(def, { t: { state: 'SUCCEEDED' }, c: { state: 'SUCCEEDED' } }),
    ).toEqual({ e1: 'active' });
  });

  it('deactivates edges out of failed nodes', () => {
    expect(computeEdgeStates(def, { t: { state: 'FAILED' } })).toEqual({ e1: 'inactive' });
  });

  it('uses durable edge states when payloads are hidden (viewer role)', () => {
    // A viewer cannot read the condition output, so inference alone cannot pick a branch.
    const nodes = {
      t: { state: 'SUCCEEDED' as const },
      c: { state: 'SUCCEEDED' as const },
      b: { state: 'RUNNING' as const },
    };
    expect(computeEdgeStates(def, nodes)).toEqual({ e1: 'active' });
    expect(computeEdgeStates(def, nodes, { e1: 'ACTIVE', e2: 'INACTIVE', e3: 'ACTIVE' })).toEqual({
      e1: 'active',
      e2: 'inactive',
      e3: 'running',
    });
  });
});
