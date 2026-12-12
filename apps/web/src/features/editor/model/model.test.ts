import { NodeChangeset } from '@xyflow/react';
import { validateWorkflow, type WorkflowDefinition } from '@flowforge/workflow-schema';
import { describe, expect, it } from 'vitest';
import { checkConnection } from './connection';
import {
  ancestorsOf,
  autoLayout,
  definitionToGraph,
  graphToDefinition,
  graphToPresentation,
  nextNodeId,
} from './graph';
import { createEditorStore, HISTORY_LIMIT } from './store';
import type { EditorNode } from './types';

const def: WorkflowDefinition = {
  schemaVersion: 1,
  nodes: [
    { id: 'trigger', type: 'manual_trigger', typeVersion: 1, config: {} },
    {
      id: 'check',
      type: 'condition',
      typeVersion: 1,
      config: { condition: { left: '{{ $trigger.body.n }}', op: 'gt', right: 1 } },
    },
    {
      id: 'yes',
      type: 'log',
      typeVersion: 1,
      name: 'Big',
      config: { message: 'n={{ $trigger.body.n }}' },
    },
    { id: 'no', type: 'log', typeVersion: 1, config: { message: 'small' } },
    { id: 'join', type: 'merge', typeVersion: 1, config: {} },
    {
      id: 'http',
      type: 'http_request',
      typeVersion: 1,
      config: { method: 'GET', url: 'https://example.com' },
      retryPolicy: { maxAttempts: 3 },
      timeoutMs: 5000,
    },
  ],
  edges: [
    { id: 'e1', source: 'trigger', target: 'check', sourceHandle: 'out', targetHandle: 'in' },
    { id: 'e2', source: 'check', target: 'yes', sourceHandle: 'true', targetHandle: 'in' },
    { id: 'e3', source: 'check', target: 'no', sourceHandle: 'false', targetHandle: 'in' },
    { id: 'e4', source: 'yes', target: 'join', sourceHandle: 'out', targetHandle: 'in' },
    { id: 'e5', source: 'no', target: 'join', sourceHandle: 'out', targetHandle: 'in' },
    { id: 'e6', source: 'join', target: 'http', sourceHandle: 'out', targetHandle: 'in' },
  ],
  settings: { timeoutMs: 60000, variables: { env: 'dev' } },
};

describe('graph conversion', () => {
  it('round-trips a definition without leaking presentation', () => {
    expect(validateWorkflow(def).valid).toBe(true);
    const graph = definitionToGraph(def, { nodes: { trigger: { x: 5, y: 6 } } });
    expect(graph.nodes.find((n) => n.id === 'trigger')!.position).toEqual({ x: 5, y: 6 });
    const nodes = graph.nodes.map((n) => ({
      ...n,
      selected: true,
      data: {
        ...n.data,
        runtime: {
          state: 'RUNNING' as const,
          attempt: 1,
          maxAttempts: 1,
          durationMs: null,
          nextAttemptAt: null,
        },
      },
    }));
    expect(graphToDefinition({ ...graph, nodes })).toEqual(def);
  });

  it('lays out nodes without positions by depth', () => {
    const pos = autoLayout(def);
    expect(pos.trigger!.x).toBeLessThan(pos.check!.x);
    expect(pos.join!.x).toBeGreaterThan(pos.yes!.x);
    expect(pos.yes!.y).not.toEqual(pos.no!.y);
  });

  it('writes rounded presentation separate from the definition', () => {
    const graph = definitionToGraph(def);
    graph.nodes[0]!.position = { x: 10.6, y: -3.2 };
    expect(graphToPresentation(graph.nodes, { x: 1.2, y: 2.7, zoom: 0.83333 })).toMatchObject({
      nodes: { trigger: { x: 11, y: -3 } },
      viewport: { x: 1, y: 3, zoom: 0.833 },
    });
  });

  it('generates readable unique ids', () => {
    expect(nextNodeId('http_request', [])).toBe('http');
    expect(nextNodeId('http_request', ['http', 'http_2'])).toBe('http_3');
    expect(nextNodeId('email_notification', ['email'])).toBe('email_2');
  });

  it('computes ancestors for reference suggestions', () => {
    expect(ancestorsOf('http', def.edges)).toEqual(['check', 'join', 'no', 'trigger', 'yes']);
    expect(ancestorsOf('trigger', def.edges)).toEqual([]);
  });
});

describe('checkConnection', () => {
  const { nodes, edges } = definitionToGraph(def);
  const extra = [
    ...nodes,
    {
      id: 'loose',
      type: 'workflow',
      position: { x: 0, y: 0 },
      data: { type: 'log', typeVersion: 1, config: { message: 'x' } },
    } as EditorNode,
  ];

  it.each([
    [{ source: 'http', target: 'trigger' }, /cannot have inputs/],
    [{ source: 'http', target: 'http' }, /itself/],
    [{ source: 'trigger', target: 'yes' }, /accepts one input/],
    [{ source: 'http', target: 'check' }, /accepts one input/],
    [{ source: 'check', sourceHandle: 'maybe', target: 'loose' }, /no "maybe" output/],
    [{ source: 'trigger', target: 'loose', targetHandle: 'side' }, /no "side" input/],
    [{ source: 'yes', target: 'join' }, /already connected/],
  ])('rejects %o', (conn, reason) => {
    const result = checkConnection(conn, extra, edges);
    expect(result.ok).toBe(false);
    if (!result.ok) expect(result.reason).toMatch(reason);
  });

  it('rejects cycles through merge nodes', () => {
    const withLoose = [
      ...edges,
      { id: 'x', source: 'http', target: 'loose', sourceHandle: 'out', targetHandle: 'in' },
    ];
    const result = checkConnection({ source: 'loose', target: 'join' }, extra, withLoose);
    expect(result).toEqual({ ok: false, reason: expect.stringMatching(/loop/) });
  });

  it('accepts a valid connection and extra merge inputs', () => {
    expect(checkConnection({ source: 'http', target: 'loose' }, extra, edges)).toEqual({
      ok: true,
    });
    expect(checkConnection({ source: 'trigger', target: 'join' }, extra, edges)).toEqual({
      ok: true,
    });
  });
});

describe('editor store', () => {
  const setup = () => {
    let t = 0;
    const store = createEditorStore(() => (t += 1000));
    store.getState().load({ definition: def, revision: 4 });
    return store;
  };

  it('loads clean and becomes dirty after an edit', () => {
    const store = setup();
    const s = store.getState();
    expect(s.version).toBe(s.savedVersion);
    expect(s.revision).toBe(4);
    s.updateNode('yes', { name: 'Large' });
    expect(store.getState().version).not.toBe(store.getState().savedVersion);
  });

  it('undoes and redoes edits, adds and connections', () => {
    const store = setup();
    const id = store.getState().addNode('log', { x: 1, y: 1 })!;
    expect(id).toBe('log');
    expect(store.getState().connect({ source: 'http', target: 'log' })).toEqual({ ok: true });
    expect(store.getState().edges).toHaveLength(7);
    store.getState().undo();
    expect(store.getState().edges).toHaveLength(6);
    store.getState().undo();
    expect(store.getState().nodes.find((n) => n.id === 'log')).toBeUndefined();
    store.getState().redo();
    store.getState().redo();
    expect(store.getState().edges).toHaveLength(7);
    // A new edit clears the redo stack.
    store.getState().undo();
    store.getState().updateNode('no', { name: 'Small' });
    store.getState().redo();
    expect(store.getState().edges).toHaveLength(6);
  });

  it('coalesces rapid edits of the same field into one undo step', () => {
    let t = 0;
    const store = createEditorStore(() => (t += 100));
    store.getState().load({ definition: def, revision: 1 });
    for (const msg of ['a', 'ab', 'abc'])
      store.getState().updateNode('no', { config: { message: msg } }, 'message');
    expect(store.getState().past).toHaveLength(1);
    store.getState().undo();
    expect(store.getState().nodes.find((n) => n.id === 'no')!.data.config).toEqual({
      message: 'small',
    });
  });

  it('bounds history', () => {
    const store = setup();
    for (let i = 0; i < HISTORY_LIMIT + 20; i++)
      store.getState().updateNode('no', { name: `n${i}` });
    expect(store.getState().past).toHaveLength(HISTORY_LIMIT);
  });

  it('copies and pastes a selection with remapped ids, internal edges and an offset', () => {
    const store = setup();
    store.setState((s) => ({
      nodes: s.nodes.map((n) => ({
        ...n,
        selected: n.id === 'yes' || n.id === 'join' || n.id === 'trigger',
      })),
    }));
    expect(store.getState().copySelection()).toBe(3);
    expect(store.getState().paste()).toBe(2); // the trigger is not duplicated
    const state = store.getState();
    const pasted = state.nodes.filter((n) => n.selected);
    expect(pasted.map((n) => n.id).sort()).toEqual(['log', 'merge']);
    const original = state.nodes.find((n) => n.id === 'yes')!;
    expect(pasted.find((n) => n.id === 'log')!.position).toEqual({
      x: original.position.x + 40,
      y: original.position.y + 40,
    });
    expect(state.edges.some((e) => e.source === 'log' && e.target === 'merge')).toBe(true);
    expect(state.edges).toHaveLength(7);
  });

  it('deletes selected nodes together with their edges', () => {
    const store = setup();
    store.getState().selectOnly('join');
    store.getState().deleteSelection();
    const s = store.getState();
    expect(s.nodes.map((n) => n.id)).not.toContain('join');
    expect(s.edges.map((e) => e.id).sort()).toEqual(['e1', 'e2', 'e3']);
  });

  it('removes edges of nodes removed through React Flow changes', () => {
    const store = setup();
    store
      .getState()
      .onNodesChange(new NodeChangeset<EditorNode>([{ type: 'remove', id: 'check' }]));
    expect(
      store
        .getState()
        .edges.map((e) => e.id)
        .sort(),
    ).toEqual(['e4', 'e5', 'e6']);
    store.getState().undo();
    expect(store.getState().edges).toHaveLength(6);
  });

  it('records one history entry per drag and marks dirty at drag end', () => {
    const store = setup();
    const v0 = store.getState().version;
    store
      .getState()
      .onNodesChange(
        new NodeChangeset<EditorNode>([
          { type: 'position', id: 'no', position: { x: 50, y: 50 }, dragging: true },
        ]),
      );
    store
      .getState()
      .onNodesChange(
        new NodeChangeset<EditorNode>([
          { type: 'position', id: 'no', position: { x: 60, y: 60 }, dragging: true },
        ]),
      );
    expect(store.getState().version).toBe(v0);
    store
      .getState()
      .onNodesChange(
        new NodeChangeset<EditorNode>([
          { type: 'position', id: 'no', position: { x: 70, y: 70 }, dragging: false },
        ]),
      );
    expect(store.getState().past).toHaveLength(1);
    expect(store.getState().version).toBe(v0 + 1);
  });

  it('renames a node and rewrites edges and references', () => {
    const store = setup();
    store.getState().updateNode('http', {
      config: { method: 'GET', url: 'https://x/{{ $nodes.join.output.branches }}' },
    });
    expect(store.getState().renameNode('join', 'Bad Id')).toMatch(/lowercase/);
    expect(store.getState().renameNode('join', 'yes')).toMatch(/already/);
    expect(store.getState().renameNode('join', 'combined')).toBeNull();
    const s = store.getState();
    expect(s.edges.filter((e) => e.source === 'combined' || e.target === 'combined')).toHaveLength(
      3,
    );
    expect(s.nodes.find((n) => n.id === 'http')!.data.config.url).toBe(
      'https://x/{{ $nodes.combined.output.branches }}',
    );
    expect(validateWorkflow(s.definition()).valid).toBe(true);
  });

  it('removes optional properties when patched with undefined', () => {
    const store = setup();
    store.getState().updateNode('http', { retryPolicy: undefined, timeoutMs: undefined });
    const node = store
      .getState()
      .definition()
      .nodes.find((n) => n.id === 'http')!;
    expect(node).not.toHaveProperty('retryPolicy');
    expect(node).not.toHaveProperty('timeoutMs');
  });
});

describe('nextNodePosition', () => {
  it('places a clicked node to the right of the selected node without overlapping', async () => {
    const { nextNodePosition } = await import('./graph');
    expect(nextNodePosition([])).toBeNull();
    const nodes = [{ position: { x: 0, y: 0 }, selected: true }, { position: { x: 300, y: 0 } }];
    expect(nextNodePosition(nodes)).toEqual({ x: 300, y: 110 });
    expect(
      nextNodePosition([{ position: { x: 0, y: 0 } }, { position: { x: 600, y: 40 } }]),
    ).toEqual({ x: 900, y: 40 });
  });
});
