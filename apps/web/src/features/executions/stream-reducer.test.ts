import { describe, expect, it } from 'vitest';
import {
  initialStreamState,
  reconnectDelay,
  streamReducer,
  type ExecutionEvent,
} from './stream-reducer';

const ev = (seq: number, type: string, nodeId: string | null = null): ExecutionEvent => ({
  seq,
  type,
  nodeId,
  attempt: nodeId ? 1 : null,
  payload: {},
  createdAt: new Date(seq * 1000).toISOString(),
});

describe('streamReducer', () => {
  it('orders events, drops duplicates and tracks the last sequence', () => {
    let s = streamReducer(initialStreamState, {
      type: 'events',
      events: [ev(2, 'execution.started'), ev(1, 'execution.queued')],
    });
    s = streamReducer(s, {
      type: 'events',
      events: [ev(2, 'execution.started'), ev(3, 'node.started', 'a')],
    });
    expect(s.events.map((e) => e.seq)).toEqual([1, 2, 3]);
    expect(s.lastSeq).toBe(3);
    expect(s.executionStatus).toBe('RUNNING');
    expect(s.nodeStates.a?.state).toBe('RUNNING');
  });

  it('returns the same object when nothing new arrives (no re-render)', () => {
    const s = streamReducer(initialStreamState, {
      type: 'events',
      events: [ev(1, 'execution.queued')],
    });
    expect(streamReducer(s, { type: 'events', events: [ev(1, 'execution.queued')] })).toBe(s);
  });

  it('derives the latest node state even when events arrive out of order', () => {
    let s = streamReducer(initialStreamState, {
      type: 'events',
      events: [ev(5, 'node.succeeded', 'a')],
    });
    s = streamReducer(s, {
      type: 'events',
      events: [ev(4, 'node.started', 'a'), ev(3, 'node.retry_scheduled', 'a')],
    });
    expect(s.nodeStates.a?.state).toBe('SUCCEEDED');
  });

  it('follows retries and terminal execution events', () => {
    const s = streamReducer(initialStreamState, {
      type: 'events',
      events: [
        ev(1, 'node.started', 'h'),
        ev(2, 'node.retry_scheduled', 'h'),
        ev(3, 'node.started', 'h'),
        ev(4, 'node.failed', 'h'),
        ev(5, 'execution.failed'),
      ],
    });
    expect(s.nodeStates.h?.state).toBe('FAILED');
    expect(s.executionStatus).toBe('FAILED');
  });

  it('clears derived state on reset and requests a snapshot', () => {
    let s = streamReducer(initialStreamState, {
      type: 'events',
      events: [ev(1, 'execution.queued')],
    });
    s = streamReducer(s, { type: 'reset' });
    expect(s.events).toEqual([]);
    expect(s.needsSnapshot).toBe(true);
    s = streamReducer(s, { type: 'snapshot-loaded', lastEventSeq: 40 });
    expect(s.needsSnapshot).toBe(false);
    expect(s.lastSeq).toBe(40);
  });

  it('backs off exponentially to 30 s', () => {
    expect([0, 1, 2, 5, 9].map(reconnectDelay)).toEqual([1000, 2000, 4000, 30000, 30000]);
  });
});
