package orchestration

import (
	"context"
	"errors"
	"fmt"
	"time"

	"github.com/google/uuid"

	"flowforge/services/engine/internal/persistence/dbq"
	"flowforge/services/engine/internal/queue"
	"flowforge/services/engine/internal/workflow"
)

// HandleMessage processes one orchestrator-stream message. A nil error means the message may be
// acknowledged (including when it was a duplicate or obsolete).
func (e *Engine) HandleMessage(ctx context.Context, m queue.Message) error {
	var err error
	switch m.Type {
	case queue.TypeExecutionStart:
		err = e.Start(ctx, m.ExecutionID)
	case queue.TypeExecutionAdvance:
		err = e.Advance(ctx, m.ExecutionID)
	case queue.TypeExecutionCancel:
		err = e.Cancel(ctx, m.ExecutionID)
	default:
		return fmt.Errorf("unexpected message type %q on orchestrator stream", m.Type)
	}
	if errors.Is(err, ErrNotFound) {
		return nil
	}
	return err
}

// RunTimers processes due retries, due delays, passed deadlines and expired queue waits
// (execution-semantics.md §7.3). It returns the number of executions examined.
func (e *Engine) RunTimers(ctx context.Context) (int, error) {
	q := e.db.Queries()
	n := 0
	timerIDs, err := q.DueTimerExecutions(ctx, e.cfg.BatchSize)
	if err != nil {
		return n, err
	}
	deadlineIDs, err := q.DeadlineExecutions(ctx, e.cfg.BatchSize)
	if err != nil {
		return n, err
	}
	for _, id := range unique(timerIDs, deadlineIDs) {
		if err := e.advanceExecution(ctx, id, true, false); err != nil && !errors.Is(err, ErrNotFound) {
			e.log.Error("timer advance failed", "execution_id", id, "error", err)
		}
		n++
	}
	expired, err := q.ExpiredQueuedExecutions(ctx, e.cfg.BatchSize)
	if err != nil {
		return n, err
	}
	for _, id := range expired {
		if err := e.start(ctx, id, true); err != nil && !errors.Is(err, ErrNotFound) {
			e.log.Error("queue expiry failed", "execution_id", id, "error", err)
		}
		n++
	}
	return n, nil
}

// Reconcile recovers from lost messages and crashed processes using durable state only
// (execution-semantics.md §7.4). Safe to run concurrently on several replicas.
func (e *Engine) Reconcile(ctx context.Context) error {
	q := e.db.Queries()
	redispatch := e.cfg.RedispatchAfter.Seconds()

	queued, err := q.StaleQueuedExecutions(ctx, dbq.StaleQueuedExecutionsParams{AgeSeconds: redispatch, MaxRows: e.cfg.BatchSize})
	if err != nil {
		return err
	}
	for _, id := range queued {
		e.report("start_queued", e.start(ctx, id, true), id)
	}

	leases, err := q.ExpiredLeaseExecutions(ctx, e.cfg.BatchSize)
	if err != nil {
		return err
	}
	for _, id := range leases {
		e.report("lease_recovery", e.recoverLeases(ctx, id), id)
	}

	ready, err := q.StaleReadyExecutions(ctx, dbq.StaleReadyExecutionsParams{AgeSeconds: redispatch, MaxRows: e.cfg.BatchSize})
	if err != nil {
		return err
	}
	for _, id := range ready {
		e.report("redispatch", e.redispatch(ctx, id), id)
	}

	unprop, err := q.UnpropagatedExecutions(ctx, dbq.UnpropagatedExecutionsParams{AgeSeconds: 2, MaxRows: e.cfg.BatchSize})
	if err != nil {
		return err
	}
	stalled, err := q.StalledExecutions(ctx, dbq.StalledExecutionsParams{AgeSeconds: e.cfg.StallAfter.Seconds(), MaxRows: e.cfg.BatchSize})
	if err != nil {
		return err
	}
	for _, id := range unique(unprop, stalled) {
		e.report("advance_stalled", e.advanceExecution(ctx, id, true, true), id)
	}
	return nil
}

func (e *Engine) report(action string, err error, id uuid.UUID) {
	if err != nil && !errors.Is(err, ErrNotFound) {
		e.log.Error("reconciler action failed", "action", action, "execution_id", id, "error", err)
	}
}

// recoverLeases resolves RUNNING nodes whose lease expired (worker crashed or partitioned).
// The update is conditional on the lease still being expired with the same fencing token, so a
// worker that renews in the meantime keeps its claim.
func (e *Engine) recoverLeases(ctx context.Context, id uuid.UUID) error {
	return e.withExecution(ctx, id, true, func(t *execTx) error {
		if IsTerminalExecution(t.ex.Status) || t.ex.Status == StatusQueued {
			return nil
		}
		g, err := e.loadGraph(t)
		if err != nil {
			return err
		}
		changed := false
		for _, nid := range g.order {
			n := g.nodes[nid]
			if n.State != NodeRunning || n.LeaseExpiresAt == nil || n.LeaseExpiresAt.After(t.now) {
				continue
			}
			newState, code, msg := leaseRecoveryOutcome(t.ex.StopReason, n)
			var next, finished *time.Time
			if newState == NodeRetryWait {
				next = ptrTime(t.now)
			} else {
				finished = ptrTime(t.now)
			}
			errJSON := errorJSON(code, msg, nil)
			rows, err := t.q.RecoverExpiredNode(t.ctx, dbq.RecoverExpiredNodeParams{
				ID: n.ID, FencingToken: n.FencingToken, NewState: newState, NextAttemptAt: next, FinishedAt: finished, Error: errJSON,
			})
			if err != nil {
				return fmt.Errorf("recover node %s: %w", nid, err)
			}
			if rows == 0 {
				continue
			}
			class := "ambiguous"
			if newState == NodeCancelled {
				class = "cancelled"
			}
			if err := t.q.AbandonAttempt(t.ctx, dbq.AbandonAttemptParams{NodeExecutionID: n.ID, Attempt: n.Attempt, Error: errJSON, ErrorClass: &class}); err != nil {
				return err
			}
			previousOwner := deref(n.LeaseOwner)
			// Reflect the write in memory so advance sees the new state.
			n.State, n.origState = newState, newState
			n.NextAttemptAt, n.FinishedAt, n.Error = next, finished, errJSON
			n.LeaseOwner, n.LeaseExpiresAt = nil, nil
			if err := t.event("recovery.lease_expired", nid, n.Attempt, map[string]any{"previousOwner": previousOwner, "resolution": newState}); err != nil {
				return err
			}
			if err := t.event(nodeEventForState(newState), nid, n.Attempt, map[string]any{"state": newState, "error": map[string]any{"code": code}}); err != nil {
				return err
			}
			t.eff.leaseRecoveries = append(t.eff.leaseRecoveries, newState)
			changed = true
		}
		if !changed {
			return nil
		}
		return e.advance(t, g)
	})
}

func leaseRecoveryOutcome(stopReason *string, n *nodeRow) (state, code, message string) {
	switch {
	case stopReason != nil:
		return NodeCancelled, "cancelled", "worker lease expired while the execution was stopping"
	case !workflow.IsIdempotent(n.node):
		return NodeOutcomeUnknown, "outcome-unknown", "the worker lost its lease while performing a non-idempotent operation; the side effect may or may not have happened and will not be repeated automatically"
	case n.Attempt < n.MaxAttempts:
		return NodeRetryWait, "lease-expired", "the worker lost its lease; the attempt will be retried"
	default:
		return NodeFailed, "lease-expired", "the worker lost its lease on the final permitted attempt"
	}
}

func nodeEventForState(s string) string {
	switch s {
	case NodeSucceeded:
		return "node.succeeded"
	case NodeFailed:
		return "node.failed"
	case NodeRetryWait:
		return "node.retry_scheduled"
	case NodeCancelled:
		return "node.cancelled"
	case NodeTimedOut:
		return "node.timed_out"
	case NodeOutcomeUnknown:
		return "node.outcome_unknown"
	}
	return "node.failed"
}

// redispatch re-sends dispatch messages for READY nodes whose message appears lost. Bounded:
// each node is re-sent at most once per ENGINE_REDISPATCH_AFTER window (dispatched_at bump).
func (e *Engine) redispatch(ctx context.Context, id uuid.UUID) error {
	return e.withExecution(ctx, id, true, func(t *execTx) error {
		if t.ex.Status != StatusRunning || t.ex.StopReason != nil {
			return nil
		}
		g, err := e.loadGraph(t)
		if err != nil {
			return err
		}
		cutoff := t.now.Add(-e.cfg.RedispatchAfter)
		for _, nid := range g.order {
			n := g.nodes[nid]
			if n.State != NodeReady || n.DispatchedAt == nil || n.DispatchedAt.After(cutoff) {
				continue
			}
			n.DispatchedAt = ptrTime(t.now)
			n.changed = true
			nodeExecID := n.ID
			if err := t.outbox("node.dispatch", &nodeExecID, int(n.Attempt)+1); err != nil {
				return err
			}
			if err := t.event("recovery.redispatched", nid, n.Attempt+1, map[string]any{"reason": "dispatch message not consumed within redispatch window"}); err != nil {
				return err
			}
			t.eff.actions = append(t.eff.actions, "redispatch")
		}
		return e.advance(t, g)
	})
}

func unique(lists ...[]uuid.UUID) []uuid.UUID {
	seen := map[uuid.UUID]bool{}
	var out []uuid.UUID
	for _, l := range lists {
		for _, id := range l {
			if !seen[id] {
				seen[id] = true
				out = append(out, id)
			}
		}
	}
	return out
}

func deref(s *string) string {
	if s == nil {
		return ""
	}
	return *s
}
