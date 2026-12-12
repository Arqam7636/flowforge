package orchestration

import (
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"time"

	"github.com/google/uuid"

	"flowforge/services/engine/internal/persistence"
	"flowforge/services/engine/internal/persistence/dbq"
	"flowforge/services/engine/internal/queue"
	"flowforge/services/engine/internal/workflow"
)

// ClaimOutcome says what the worker should do with a dispatch message.
type ClaimOutcome int

const (
	// ClaimObsolete: duplicate, stale or cancelled — acknowledge without executing.
	ClaimObsolete ClaimOutcome = iota
	// ClaimAcquired: the worker holds the lease and must execute and complete the node.
	ClaimAcquired
	// ClaimBackpressure: a distributed limit is reached; leave the message pending for redelivery.
	ClaimBackpressure
)

// Claim describes an acquired node attempt.
type Claim struct {
	ExecutionID     uuid.UUID
	WorkspaceID     uuid.UUID
	WorkflowID      uuid.UUID
	NodeExecutionID uuid.UUID
	NodeID          string
	NodeType        string
	Attempt         int32
	MaxAttempts     int32
	FencingToken    int64
	Definition      *workflow.Definition
	Node            *workflow.Node
	TriggerOutput   []byte
	StartedAt       time.Time
}

// ClaimNode implements execution-semantics.md §8.1.
func (e *Engine) ClaimNode(ctx context.Context, executionID, nodeExecutionID uuid.UUID, workerID string, lease time.Duration) (ClaimOutcome, *Claim, error) {
	outcome := ClaimObsolete
	var claim *Claim
	err := e.withExecution(ctx, executionID, false, func(t *execTx) error {
		outcome, claim = ClaimObsolete, nil
		if t.ex.Status != StatusRunning || t.ex.StopReason != nil {
			return nil
		}
		if e.cfg.WorkspaceMaxRunningNodes > 0 {
			running, err := t.q.CountRunningNodesInWorkspace(t.ctx, t.ex.WorkspaceID)
			if err != nil {
				return err
			}
			if running >= e.cfg.WorkspaceMaxRunningNodes {
				outcome = ClaimBackpressure
				return nil
			}
		}
		owner := workerID
		row, err := t.q.ClaimNodeExecution(t.ctx, dbq.ClaimNodeExecutionParams{
			WorkerID: &owner, LeaseSeconds: lease.Seconds(), ID: nodeExecutionID, ExecutionID: executionID,
		})
		if persistence.IsNoRows(err) {
			return nil
		}
		if err != nil {
			return fmt.Errorf("claim: %w", err)
		}
		def, err := e.definition(t.ctx, t.q, t.ex.WorkflowVersionID, t.ex.WorkspaceID)
		if err != nil {
			return err
		}
		node, ok := def.NodeByID(row.NodeID)
		if !ok {
			return fmt.Errorf("node %q missing from definition", row.NodeID)
		}
		if err := t.q.InsertNodeAttempt(t.ctx, dbq.InsertNodeAttemptParams{
			NodeExecutionID: nodeExecutionID, ExecutionID: executionID, NodeID: row.NodeID,
			Attempt: row.Attempt, FencingToken: row.FencingToken, WorkerID: workerID,
		}); err != nil {
			return fmt.Errorf("insert attempt: %w", err)
		}
		if err := t.event("node.started", row.NodeID, row.Attempt, map[string]any{"state": NodeRunning, "attempt": row.Attempt, "maxAttempts": row.MaxAttempts}); err != nil {
			return err
		}
		outcome = ClaimAcquired
		claim = &Claim{
			ExecutionID: executionID, WorkspaceID: t.ex.WorkspaceID, WorkflowID: t.ex.WorkflowID, NodeExecutionID: nodeExecutionID,
			NodeID: row.NodeID, NodeType: row.NodeType, Attempt: row.Attempt, MaxAttempts: row.MaxAttempts,
			FencingToken: row.FencingToken, Definition: def, Node: node, StartedAt: t.now,
		}
		return nil
	})
	if errors.Is(err, ErrNotFound) {
		return ClaimObsolete, nil, nil
	}
	return outcome, claim, err
}

// RenewLease extends the lease. lost=true means the worker was fenced out (lease expired and
// recovered, or the node was resolved); stopReason reports a requested execution stop.
func (e *Engine) RenewLease(ctx context.Context, nodeExecutionID uuid.UUID, token int64, lease time.Duration) (stopReason *string, lost bool, err error) {
	sr, err := e.db.Queries().RenewLease(ctx, dbq.RenewLeaseParams{ID: nodeExecutionID, FencingToken: token, LeaseSeconds: lease.Seconds()})
	if persistence.IsNoRows(err) {
		return nil, true, nil
	}
	if err != nil {
		return nil, false, err
	}
	return sr, false, nil
}

// NodeError is a sanitized error recorded on a node (never contains secrets).
type NodeError struct {
	Code    string         `json:"code"`
	Message string         `json:"message"`
	Details map[string]any `json:"details,omitempty"`
}

// Outcome is the worker's result for one attempt.
type Outcome struct {
	State       string // node state to record
	Output      []byte // SUCCEEDED only
	Error       *NodeError
	ErrorClass  string // retryable | permanent | ambiguous | cancelled
	RetryDelay  time.Duration
	AttemptStat string // node_attempts.status
	LogEvent    map[string]any
}

// CompleteNode implements the fenced completion of execution-semantics.md §8.3. stale=true means
// the result was discarded because the worker no longer owned the attempt.
func (e *Engine) CompleteNode(ctx context.Context, c *Claim, o Outcome) (stale bool, err error) {
	err = e.withExecution(ctx, c.ExecutionID, false, func(t *execTx) error {
		stale = false
		var errJSON []byte
		if o.Error != nil {
			o.Error.Message = truncate(o.Error.Message, 2000)
			errJSON, _ = json.Marshal(o.Error)
		}
		var finished, next *time.Time
		if o.State == NodeRetryWait {
			next = ptrTime(t.now.Add(o.RetryDelay))
		} else {
			finished = ptrTime(t.now)
		}
		rows, err := t.q.CompleteNodeExecution(t.ctx, dbq.CompleteNodeExecutionParams{
			ID: c.NodeExecutionID, FencingToken: c.FencingToken, NewState: o.State, Output: o.Output, Error: errJSON,
			FinishedAt: finished, NextAttemptAt: next,
		})
		if err != nil {
			return fmt.Errorf("complete node: %w", err)
		}
		if rows == 0 {
			stale = true
			t.eff.staleDiscarded = true
			return nil
		}
		var class *string
		if o.ErrorClass != "" {
			class = &o.ErrorClass
		}
		var size *int32
		if o.Output != nil {
			s := int32(len(o.Output))
			size = &s
		}
		if err := t.q.FinishNodeAttempt(t.ctx, dbq.FinishNodeAttemptParams{
			NodeExecutionID: c.NodeExecutionID, Attempt: c.Attempt, Status: o.AttemptStat, ErrorClass: class, Error: errJSON, OutputBytes: size,
		}); err != nil {
			return err
		}
		if o.LogEvent != nil {
			if err := t.event("node.log", c.NodeID, c.Attempt, o.LogEvent); err != nil {
				return err
			}
		}
		payload := map[string]any{"state": o.State, "attempt": c.Attempt, "durationMs": t.now.Sub(c.StartedAt).Milliseconds()}
		if o.Error != nil {
			payload["error"] = map[string]any{"code": o.Error.Code, "message": truncate(o.Error.Message, 300)}
		}
		if next != nil {
			payload["retryAt"] = next.UTC().Format(time.RFC3339Nano)
			t.eff.retries = append(t.eff.retries, c.NodeType)
		}
		if err := t.event(nodeEventForState(o.State), c.NodeID, c.Attempt, payload); err != nil {
			return err
		}
		t.eff.nodeResults = append(t.eff.nodeResults, nodeResult{nodeType: c.NodeType, result: o.State, duration: t.now.Sub(c.StartedAt)})
		return t.outbox("execution.advance", nil, 0)
	})
	if errors.Is(err, ErrNotFound) {
		return true, nil
	}
	return stale, err
}

// NodeOutputs returns outputs and states of every node in an execution. Upstream rows are
// terminal and therefore immutable, so this read needs no lock.
func (e *Engine) NodeOutputs(ctx context.Context, executionID uuid.UUID) ([]dbq.ListNodeOutputsRow, error) {
	return e.db.Queries().ListNodeOutputs(ctx, executionID)
}

// CountRecentEmails supports the per-workspace email rate limit.
func (e *Engine) CountRecentEmails(ctx context.Context, workspaceID uuid.UUID) (int64, error) {
	return e.db.Queries().CountRecentEmailAttempts(ctx, workspaceID)
}

// EmailRateLimit returns the configured per-workspace hourly limit (0 = unlimited).
func (e *Engine) EmailRateLimit() int64 { return e.cfg.EmailRatePerHour }

// NewExecution describes an execution to create (scheduler and tests; the API has its own
// TypeScript implementation of the same contract).
type NewExecution struct {
	WorkspaceID       uuid.UUID
	WorkflowID        uuid.UUID
	WorkflowVersionID uuid.UUID
	WorkflowVersion   int32
	TriggerType       string
	TriggerInput      any
	ScheduleID        *uuid.UUID
	ScheduledFor      *time.Time
}

// CreateExecution inserts a QUEUED execution, its first event and the execution.start outbox
// row using the caller's transaction.
func (e *Engine) CreateExecution(ctx context.Context, q *dbq.Queries, n NewExecution) (uuid.UUID, error) {
	input, err := json.Marshal(n.TriggerInput)
	if err != nil {
		return uuid.Nil, err
	}
	var tp *string
	if s := traceParentOf(ctx); s != "" {
		tp = &s
	}
	id, err := q.InsertExecution(ctx, dbq.InsertExecutionParams{
		WorkspaceID: n.WorkspaceID, WorkflowID: n.WorkflowID, WorkflowVersionID: n.WorkflowVersionID, WorkflowVersion: n.WorkflowVersion,
		TriggerType: n.TriggerType, TriggerInput: input, ScheduleID: n.ScheduleID, ScheduledFor: n.ScheduledFor,
		QueueWaitSeconds: e.cfg.MaxQueueWait.Seconds(), TraceParent: tp,
	})
	if err != nil {
		return uuid.Nil, fmt.Errorf("insert execution: %w", err)
	}
	payload, _ := json.Marshal(map[string]any{"status": StatusQueued, "triggerType": n.TriggerType})
	if err := q.InsertExecutionEvent(ctx, dbq.InsertExecutionEventParams{
		ExecutionID: id, Seq: 1, WorkspaceID: n.WorkspaceID, Type: "execution.queued", Payload: payload,
	}); err != nil {
		return uuid.Nil, err
	}
	if err := insertOutbox(ctx, q, ctx, "execution.start", id, nil, 0); err != nil {
		return uuid.Nil, err
	}
	return id, nil
}

// DeadLetter records a poison or over-delivered message for diagnostics.
func (e *Engine) DeadLetter(ctx context.Context, stream, group string, d queue.Delivery, reason string) error {
	raw := d.Payload
	if len(raw) > 8192 {
		raw = raw[:8192]
	}
	return e.db.Queries().InsertDeadLetter(ctx, dbq.InsertDeadLetterParams{
		Stream: stream, MessageID: d.ID, ConsumerGroup: group, RawPayload: raw, Reason: reason, DeliveryCount: int32(d.DeliveryCount),
	})
}
