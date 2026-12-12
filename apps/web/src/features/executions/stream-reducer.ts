import type { Schemas } from '@/lib/api';

export type ExecutionEvent = Schemas['ExecutionEvent'];
export type ExecutionStatus = Schemas['ExecutionStatus'];
export type NodeState = Schemas['NodeState'];
export type ConnectionStatus = 'idle' | 'connecting' | 'live' | 'reconnecting' | 'ended' | 'error';

export const MAX_EVENTS = 5000;

const NODE_EVENT_STATE: Record<string, NodeState> = {
  'node.ready': 'READY',
  'node.started': 'RUNNING',
  'node.succeeded': 'SUCCEEDED',
  'node.failed': 'FAILED',
  'node.retry_scheduled': 'RETRY_WAIT',
  'node.waiting': 'WAITING',
  'node.skipped': 'SKIPPED',
  'node.cancelled': 'CANCELLED',
  'node.timed_out': 'TIMED_OUT',
  'node.outcome_unknown': 'OUTCOME_UNKNOWN',
};

const EXECUTION_EVENT_STATUS: Record<string, ExecutionStatus> = {
  'execution.queued': 'QUEUED',
  'execution.started': 'RUNNING',
  'execution.cancel_requested': 'CANCELLING',
  'execution.succeeded': 'SUCCEEDED',
  'execution.failed': 'FAILED',
  'execution.cancelled': 'CANCELLED',
  'execution.timed_out': 'TIMED_OUT',
};

export function nodeStateForEvent(type: string): NodeState | undefined {
  return NODE_EVENT_STATE[type];
}

export function executionStatusForEvent(type: string): ExecutionStatus | undefined {
  return EXECUTION_EVENT_STATUS[type];
}

export interface StreamState {
  /** Events ordered by seq, without duplicates. */
  events: ExecutionEvent[];
  lastSeq: number;
  /** Latest state per node id derived from events (overrides the snapshot while live). */
  nodeStates: Record<string, { state: NodeState; attempt: number | null; seq: number }>;
  executionStatus: ExecutionStatus | null;
  connection: ConnectionStatus;
  /** Set by a server `reset`: retained history no longer covers our cursor. */
  needsSnapshot: boolean;
}

export type StreamAction =
  | { type: 'events'; events: ExecutionEvent[] }
  | { type: 'reset' }
  | { type: 'snapshot-loaded'; lastEventSeq: number }
  | { type: 'connection'; status: ConnectionStatus };

export const initialStreamState: StreamState = {
  events: [],
  lastSeq: 0,
  nodeStates: {},
  executionStatus: null,
  connection: 'idle',
  needsSnapshot: false,
};

function applyEvent(state: StreamState, e: ExecutionEvent): void {
  const nodeState = nodeStateForEvent(e.type);
  if (nodeState && e.nodeId) {
    const prev = state.nodeStates[e.nodeId];
    if (!prev || prev.seq < e.seq)
      state.nodeStates[e.nodeId] = { state: nodeState, attempt: e.attempt, seq: e.seq };
  }
  const status = executionStatusForEvent(e.type);
  if (status) state.executionStatus = status;
}

export function streamReducer(state: StreamState, action: StreamAction): StreamState {
  switch (action.type) {
    case 'events': {
      const known = new Set(state.events.map((e) => e.seq));
      const fresh = action.events.filter((e) => !known.has(e.seq) && (known.add(e.seq), true));
      if (fresh.length === 0) return state;
      const events = [...state.events, ...fresh].sort((a, b) => a.seq - b.seq).slice(-MAX_EVENTS);
      // Re-derive from the ordered list so out-of-order delivery cannot leave a stale state.
      const next: StreamState = { ...state, events, nodeStates: {}, executionStatus: null };
      for (const e of events) applyEvent(next, e);
      next.lastSeq = Math.max(state.lastSeq, events.at(-1)!.seq);
      return next;
    }
    case 'reset':
      return { ...initialStreamState, connection: state.connection, needsSnapshot: true };
    case 'snapshot-loaded':
      return {
        ...state,
        needsSnapshot: false,
        lastSeq: Math.max(state.lastSeq, action.lastEventSeq),
      };
    case 'connection':
      return state.connection === action.status ? state : { ...state, connection: action.status };
  }
}

/** Exponential backoff with a ceiling for manual reconnects (EventSource's own retry covers most drops). */
export function reconnectDelay(attempt: number): number {
  return Math.min(30_000, 1000 * 2 ** Math.min(attempt, 5));
}
