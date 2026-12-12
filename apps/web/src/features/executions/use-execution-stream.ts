import { useQueryClient } from '@tanstack/react-query';
import { useEffect, useReducer, useRef } from 'react';
import { SSE_EVENTS } from '@flowforge/contracts';
import { api, unwrap } from '@/lib/api';
import { qk } from '@/lib/query-keys';
import {
  executionStatusForEvent,
  initialStreamState,
  nodeStateForEvent,
  reconnectDelay,
  streamReducer,
  type ExecutionEvent,
} from './stream-reducer';

const MAX_BACKFILL_PAGES = 25;

async function fetchEventsAfter(
  workspaceId: string,
  executionId: string,
  after: number,
  signal: AbortSignal,
): Promise<ExecutionEvent[]> {
  const out: ExecutionEvent[] = [];
  let cursor = after;
  for (let page = 0; page < MAX_BACKFILL_PAGES; page++) {
    const res = await unwrap(
      api.GET('/workspaces/{workspaceId}/executions/{executionId}/events', {
        params: { path: { workspaceId, executionId }, query: { after: cursor, limit: 500 } },
        signal,
      }),
    );
    out.push(...res.items);
    cursor = res.nextAfter;
    if (!res.hasMore) break;
  }
  return out;
}

/**
 * Live execution events: backfills persisted history over REST, then follows the SSE stream.
 * Recovers from disconnects (EventSource's Last-Event-ID retry, plus manual reconnect with
 * `?after=` when the browser gives up), and from `reset` (cursor older than retained history)
 * by reloading the snapshot.
 */
export function useExecutionStream(workspaceId: string, executionId: string, active: boolean) {
  const [state, dispatch] = useReducer(streamReducer, initialStreamState);
  const qc = useQueryClient();
  const lastSeqRef = useRef(0);
  useEffect(() => {
    lastSeqRef.current = Math.max(lastSeqRef.current, state.lastSeq);
  }, [state.lastSeq]);
  const [generation, bumpGeneration] = useReducer((n: number) => n + 1, 0);

  // Refresh outputs (nodes) and status (detail) when events arrive; throttled.
  const refreshTimer = useRef<ReturnType<typeof setTimeout> | null>(null);
  const scheduleRefresh = () => {
    if (refreshTimer.current) return;
    refreshTimer.current = setTimeout(() => {
      refreshTimer.current = null;
      void qc.invalidateQueries({ queryKey: qk.executionNodes(workspaceId, executionId) });
      void qc.invalidateQueries({ queryKey: qk.execution(workspaceId, executionId), exact: true });
    }, 400);
  };

  useEffect(
    () => () => {
      if (refreshTimer.current) clearTimeout(refreshTimer.current);
    },
    [],
  );

  useEffect(() => {
    if (!state.needsSnapshot) return;
    void (async () => {
      await qc.invalidateQueries({ queryKey: qk.execution(workspaceId, executionId) });
      const detail = await qc.fetchQuery({
        queryKey: qk.execution(workspaceId, executionId),
        queryFn: ({ signal }) =>
          unwrap(
            api.GET('/workspaces/{workspaceId}/executions/{executionId}', {
              params: { path: { workspaceId, executionId } },
              signal,
            }),
          ),
      });
      // Continue from the snapshot: events older than it are no longer retained.
      dispatch({ type: 'snapshot-loaded', lastEventSeq: detail.lastEventSeq });
      lastSeqRef.current = detail.lastEventSeq;
      bumpGeneration();
    })();
  }, [state.needsSnapshot, qc, workspaceId, executionId]);

  useEffect(() => {
    const controller = new AbortController();
    let source: EventSource | null = null;
    let retryTimer: ReturnType<typeof setTimeout> | null = null;
    let attempts = 0;
    let closed = false;

    const onEvents = (events: ExecutionEvent[]) => {
      if (events.length === 0) return;
      dispatch({ type: 'events', events });
      const status = events
        .map((e) => executionStatusForEvent(e.type))
        .filter(Boolean)
        .at(-1);
      if (status) {
        qc.setQueryData(qk.execution(workspaceId, executionId), (old: unknown) =>
          old && typeof old === 'object' ? { ...(old as object), status } : old,
        );
      }
      if (events.some((e) => nodeStateForEvent(e.type) || executionStatusForEvent(e.type)))
        scheduleRefresh();
    };

    const open = () => {
      if (closed) return;
      dispatch({ type: 'connection', status: attempts === 0 ? 'connecting' : 'reconnecting' });
      const url = `/api/v1/workspaces/${encodeURIComponent(workspaceId)}/executions/${encodeURIComponent(executionId)}/stream?after=${lastSeqRef.current}`;
      source = new EventSource(url, { withCredentials: true });
      source.onopen = () => {
        attempts = 0;
        dispatch({ type: 'connection', status: 'live' });
      };
      // Proxies may hold response headers until the first frame, delaying `open`; any frame
      // (event or heartbeat) proves the stream is live.
      const markLive = () => {
        attempts = 0;
        dispatch({ type: 'connection', status: 'live' });
      };
      source.addEventListener(SSE_EVENTS.heartbeat, markLive);
      source.addEventListener(SSE_EVENTS.event, (msg) => {
        markLive();
        try {
          onEvents([JSON.parse((msg as MessageEvent<string>).data) as ExecutionEvent]);
        } catch {
          /* malformed frame: ignore; the next snapshot refresh reconciles */
        }
      });
      source.addEventListener(SSE_EVENTS.reset, () => {
        source?.close();
        dispatch({ type: 'reset' });
      });
      source.addEventListener(SSE_EVENTS.end, () => {
        closed = true;
        source?.close();
        dispatch({ type: 'connection', status: 'ended' });
        scheduleRefresh();
      });
      source.onerror = () => {
        if (source?.readyState === EventSource.CLOSED && !closed) {
          // The browser stopped retrying (e.g. HTTP error): reconnect ourselves with backoff.
          dispatch({ type: 'connection', status: 'reconnecting' });
          retryTimer = setTimeout(open, reconnectDelay(attempts++));
        } else if (!closed) {
          dispatch({ type: 'connection', status: 'reconnecting' });
        }
      };
    };

    (async () => {
      try {
        onEvents(
          await fetchEventsAfter(workspaceId, executionId, lastSeqRef.current, controller.signal),
        );
      } catch (err) {
        if (controller.signal.aborted) return;
        dispatch({ type: 'connection', status: 'error' });
        void err;
      }
      if (active && !controller.signal.aborted) open();
      else if (!controller.signal.aborted) dispatch({ type: 'connection', status: 'ended' });
    })();

    return () => {
      closed = true;
      controller.abort();
      source?.close();
      if (retryTimer) clearTimeout(retryTimer);
    };
    // `active` only matters for the initial decision; generation re-runs after a reset.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [workspaceId, executionId, generation, active]);

  return state;
}
