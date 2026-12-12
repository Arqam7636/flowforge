// Package orchestration owns every durable state transition of executions, nodes and edges
// (docs/architecture/execution-semantics.md). Each operation runs in one transaction that first
// locks the execution row, reads durable state, decides, and writes — so every operation is
// idempotent with respect to duplicate or stale messages.
package orchestration

import (
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"log/slog"
	"sync"
	"time"

	"github.com/google/uuid"
	"github.com/jackc/pgx/v5"

	"flowforge/services/engine/internal/observability"
	"flowforge/services/engine/internal/persistence"
	"flowforge/services/engine/internal/persistence/dbq"
	"flowforge/services/engine/internal/queue"
	"flowforge/services/engine/internal/workflow"
)

// Execution statuses.
const (
	StatusQueued     = "QUEUED"
	StatusRunning    = "RUNNING"
	StatusCancelling = "CANCELLING"
	StatusSucceeded  = "SUCCEEDED"
	StatusFailed     = "FAILED"
	StatusCancelled  = "CANCELLED"
	StatusTimedOut   = "TIMED_OUT"
)

// Node states.
const (
	NodePending        = "PENDING"
	NodeReady          = "READY"
	NodeRunning        = "RUNNING"
	NodeRetryWait      = "RETRY_WAIT"
	NodeWaiting        = "WAITING"
	NodeSucceeded      = "SUCCEEDED"
	NodeFailed         = "FAILED"
	NodeSkipped        = "SKIPPED"
	NodeCancelled      = "CANCELLED"
	NodeTimedOut       = "TIMED_OUT"
	NodeOutcomeUnknown = "OUTCOME_UNKNOWN"
)

// IsTerminalNode reports whether a node state is terminal.
func IsTerminalNode(s string) bool {
	switch s {
	case NodeSucceeded, NodeFailed, NodeSkipped, NodeCancelled, NodeTimedOut, NodeOutcomeUnknown:
		return true
	}
	return false
}

// IsTerminalExecution reports whether an execution status is terminal.
func IsTerminalExecution(s string) bool {
	switch s {
	case StatusSucceeded, StatusFailed, StatusCancelled, StatusTimedOut:
		return true
	}
	return false
}

// ErrNotFound means the execution row does not exist (e.g. removed by retention); messages
// referring to it are obsolete.
var ErrNotFound = errors.New("execution not found")

// Notifier publishes best-effort wake-ups after commit.
type Notifier interface {
	Notify(ctx context.Context, channel, message string)
}

// Config tunes orchestration behaviour.
type Config struct {
	MaxParallelNodes         int
	GlobalMaxRunning         int64
	WorkspaceMaxRunningNodes int64
	MaxQueueWait             time.Duration
	RedispatchAfter          time.Duration
	StallAfter               time.Duration
	Limits                   workflow.Limits
	BatchSize                int32
	EmailRatePerHour         int64
	// MaxDelay caps delay nodes (0 = no cap beyond the schema's 7 days); set in demo mode.
	MaxDelay time.Duration
}

// Engine performs durable state transitions.
type Engine struct {
	db       *persistence.DB
	notifier Notifier
	cfg      Config
	log      *slog.Logger
	metrics  *observability.Metrics
	defs     *definitionCache
}

// New creates an Engine.
func New(db *persistence.DB, notifier Notifier, cfg Config, log *slog.Logger, m *observability.Metrics) *Engine {
	if cfg.BatchSize <= 0 {
		cfg.BatchSize = 100
	}
	if cfg.Limits.MaxNodes == 0 {
		cfg.Limits = workflow.DefaultLimits
	}
	if m == nil {
		m = observability.NewMetrics()
	}
	return &Engine{db: db, notifier: notifier, cfg: cfg, log: log, metrics: m, defs: newDefinitionCache(512)}
}

// DB exposes the database handle (used by the scheduler and maintenance jobs).
func (e *Engine) DB() *persistence.DB { return e.db }

// ---- definition cache --------------------------------------------------------------------

// definitionCache caches parsed published versions. Versions are immutable, so entries never
// need invalidation; the cache is bounded and simply resets when full.
type definitionCache struct {
	mu    sync.Mutex
	max   int
	items map[uuid.UUID]*workflow.Definition
}

func newDefinitionCache(max int) *definitionCache {
	return &definitionCache{max: max, items: map[uuid.UUID]*workflow.Definition{}}
}

// InvalidDefinitionError is returned when a published version fails engine validation.
type InvalidDefinitionError struct{ Result workflow.Result }

func (e *InvalidDefinitionError) Error() string {
	return fmt.Sprintf("workflow definition rejected by engine validation: %v", e.Result.Codes())
}

func (e *Engine) definition(ctx context.Context, q *dbq.Queries, versionID, workspaceID uuid.UUID) (*workflow.Definition, error) {
	e.defs.mu.Lock()
	d, ok := e.defs.items[versionID]
	e.defs.mu.Unlock()
	if ok {
		return d, nil
	}
	row, err := q.GetVersionDefinition(ctx, dbq.GetVersionDefinitionParams{ID: versionID, WorkspaceID: workspaceID})
	if err != nil {
		return nil, fmt.Errorf("load version %s: %w", versionID, err)
	}
	def, res, err := workflow.Parse(row.Definition, e.cfg.Limits)
	if err != nil {
		return nil, &InvalidDefinitionError{Result: workflow.Result{Errors: []workflow.Issue{{Code: "SCHEMA_VIOLATION", Message: err.Error()}}}}
	}
	if !res.Valid {
		return nil, &InvalidDefinitionError{Result: res}
	}
	e.defs.mu.Lock()
	if len(e.defs.items) >= e.defs.max {
		e.defs.items = map[uuid.UUID]*workflow.Definition{}
	}
	e.defs.items[versionID] = def
	e.defs.mu.Unlock()
	return def, nil
}

// ---- execution transaction ----------------------------------------------------------------

// effects are applied after a successful commit.
type effects struct {
	eventsWritten   bool
	broadcastCancel bool
	finished        *finishedInfo
	staleDiscarded  bool
	nodeResults     []nodeResult
	retries         []string
	leaseRecoveries []string
	actions         []string
}

type finishedInfo struct {
	status   string
	duration time.Duration
}

type nodeResult struct {
	nodeType, result string
	duration         time.Duration
}

// execTx is the state of one locked execution inside a transaction.
type execTx struct {
	ctx      context.Context
	q        *dbq.Queries
	ex       dbq.LockExecutionRow
	now      time.Time
	seq      int64
	dirty    bool
	touch    bool
	eff      *effects
	traceCtx context.Context
}

func (t *execTx) markDirty() { t.dirty = true }

// event appends to the durable per-execution event log. Sequence numbers are allocated from
// executions.event_seq while the row is locked, so they are gap-free and ordered.
func (t *execTx) event(typ string, nodeID string, attempt int32, payload map[string]any) error {
	t.seq++
	if payload == nil {
		payload = map[string]any{}
	}
	b, err := json.Marshal(payload)
	if err != nil {
		return err
	}
	var nid *string
	if nodeID != "" {
		nid = &nodeID
	}
	var att *int32
	if attempt > 0 {
		att = &attempt
	}
	if err := t.q.InsertExecutionEvent(t.ctx, dbq.InsertExecutionEventParams{
		ExecutionID: t.ex.ID, Seq: t.seq, WorkspaceID: t.ex.WorkspaceID, Type: typ, NodeID: nid, Attempt: att, Payload: b,
	}); err != nil {
		return fmt.Errorf("insert event %s: %w", typ, err)
	}
	t.eff.eventsWritten = true
	t.dirty = true
	return nil
}

// outbox records asynchronous work in the same transaction as the state change.
func (t *execTx) outbox(typ string, nodeExecutionID *uuid.UUID, attempt int) error {
	return insertOutbox(t.ctx, t.q, t.traceCtx, typ, t.ex.ID, nodeExecutionID, attempt)
}

func insertOutbox(ctx context.Context, q *dbq.Queries, traceCtx context.Context, typ string, executionID uuid.UUID, nodeExecutionID *uuid.UUID, attempt int) error {
	m := queue.Message{V: 1, Type: typ, ExecutionID: executionID, NodeExecutionID: nodeExecutionID}
	if attempt > 0 {
		m.Attempt = &attempt
	}
	if traceCtx != nil {
		m.TraceParent = observability.TraceParent(traceCtx)
	}
	b, err := json.Marshal(m)
	if err != nil {
		return err
	}
	execID := executionID
	return q.InsertOutboxEvent(ctx, dbq.InsertOutboxEventParams{Topic: typ, ExecutionID: &execID, Payload: b})
}

func (t *execTx) save() error {
	if !t.dirty && !t.touch {
		return nil
	}
	return t.q.SaveExecution(t.ctx, dbq.SaveExecutionParams{
		ID: t.ex.ID, Status: t.ex.Status, StopReason: t.ex.StopReason, Error: t.ex.Error,
		StartedAt: t.ex.StartedAt, DeadlineAt: t.ex.DeadlineAt, FinishedAt: t.ex.FinishedAt,
		EventSeq: t.seq, LastProgressAt: t.now,
	})
}

// withExecution locks the execution and runs fn. With skipLocked, an execution currently
// locked by another replica is skipped (returns nil) — used by periodic scans so replicas
// partition work instead of queueing behind each other.
func (e *Engine) withExecution(ctx context.Context, id uuid.UUID, skipLocked bool, fn func(t *execTx) error) error {
	var eff *effects
	var executionID uuid.UUID
	err := e.db.InTx(ctx, func(ctx context.Context, _ pgx.Tx, q *dbq.Queries) error {
		eff = &effects{}
		var row dbq.LockExecutionRow
		var err error
		if skipLocked {
			var r dbq.LockExecutionSkipLockedRow
			r, err = q.LockExecutionSkipLocked(ctx, id)
			row = dbq.LockExecutionRow(r)
		} else {
			row, err = q.LockExecution(ctx, id)
		}
		if persistence.IsNoRows(err) {
			if skipLocked {
				return errSkipped
			}
			return ErrNotFound
		}
		if err != nil {
			return fmt.Errorf("lock execution: %w", err)
		}
		executionID = row.ID
		t := &execTx{ctx: ctx, q: q, ex: row, now: row.DbNow, seq: row.EventSeq, eff: eff, traceCtx: ctx}
		if err := fn(t); err != nil {
			return err
		}
		return t.save()
	})
	if errors.Is(err, errSkipped) {
		return nil
	}
	if err != nil {
		return err
	}
	e.applyEffects(ctx, executionID, eff)
	return nil
}

var errSkipped = errors.New("skipped: locked elsewhere")

func (e *Engine) applyEffects(ctx context.Context, executionID uuid.UUID, eff *effects) {
	if eff == nil {
		return
	}
	if e.notifier != nil {
		if eff.eventsWritten {
			e.notifier.Notify(ctx, queue.ChannelEvents, executionID.String())
		}
		if eff.broadcastCancel {
			e.notifier.Notify(ctx, queue.ChannelCancel, executionID.String())
		}
	}
	if eff.finished != nil {
		e.metrics.ExecutionsFinished.WithLabelValues(eff.finished.status).Inc()
		e.metrics.ExecutionDuration.WithLabelValues(eff.finished.status).Observe(eff.finished.duration.Seconds())
	}
	if eff.staleDiscarded {
		e.metrics.StaleResults.Inc()
	}
	for _, r := range eff.nodeResults {
		e.metrics.NodeResults.WithLabelValues(r.nodeType, r.result).Inc()
		if r.duration > 0 {
			e.metrics.NodeDuration.WithLabelValues(r.nodeType).Observe(r.duration.Seconds())
		}
	}
	for _, nt := range eff.retries {
		e.metrics.NodeRetries.WithLabelValues(nt).Inc()
	}
	for _, o := range eff.leaseRecoveries {
		e.metrics.LeaseRecoveries.WithLabelValues(o).Inc()
	}
	for _, a := range eff.actions {
		e.metrics.ReconcilerActions.WithLabelValues(a).Inc()
	}
}

func errorJSON(code, message string, extra map[string]any) []byte {
	m := map[string]any{"code": code, "message": truncate(message, 1000)}
	for k, v := range extra {
		m[k] = v
	}
	b, _ := json.Marshal(m)
	return b
}

func truncate(s string, n int) string {
	if len(s) <= n {
		return s
	}
	return s[:n] + "…"
}

func ptrTime(t time.Time) *time.Time { return &t }
func ptrString(s string) *string     { return &s }

func traceParentOf(ctx context.Context) string { return observability.TraceParent(ctx) }
