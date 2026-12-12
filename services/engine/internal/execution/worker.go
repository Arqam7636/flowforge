// Package execution is the worker runtime: it consumes node.dispatch messages with bounded
// concurrency, claims durable leases, runs node handlers with timeouts, heartbeats, and
// records fenced results (execution-semantics.md §8).
package execution

import (
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"log/slog"
	"os"
	"runtime/debug"
	"sync"
	"sync/atomic"
	"time"

	"github.com/google/uuid"
	"go.opentelemetry.io/otel/attribute"

	"flowforge/services/engine/internal/config"
	"flowforge/services/engine/internal/expr"
	"flowforge/services/engine/internal/nodes"
	"flowforge/services/engine/internal/observability"
	"flowforge/services/engine/internal/orchestration"
	"flowforge/services/engine/internal/queue"
	"flowforge/services/engine/internal/workflow"
)

// Options configure a Worker.
type Options struct {
	ID                string
	Concurrency       int
	LeaseDuration     time.Duration
	HeartbeatInterval time.Duration
	ClaimIdle         time.Duration
	MaxDeliveries     int64
	MaxOutputBytes    int
	ShutdownGrace     time.Duration
	BlockTimeout      time.Duration
	Faults            config.Faults
}

// Worker executes node attempts.
type Worker struct {
	opts     Options
	engine   *orchestration.Engine
	q        *queue.Client
	registry *nodes.Registry
	creds    nodes.CredentialSource
	log      *slog.Logger
	metrics  *observability.Metrics
	validate queue.Validator
	sem      chan struct{}

	mu    sync.Mutex
	tasks map[uuid.UUID]map[*task]struct{} // running tasks by execution id

	crashOnce sync.Once
	stalled   atomic.Bool
}

type task struct {
	claim  *orchestration.Claim
	cancel context.CancelCauseFunc
	poke   chan struct{}
}

// New creates a worker.
func New(opts Options, engine *orchestration.Engine, q *queue.Client, registry *nodes.Registry, creds nodes.CredentialSource, log *slog.Logger, m *observability.Metrics) *Worker {
	if opts.BlockTimeout == 0 {
		opts.BlockTimeout = 2 * time.Second
	}
	return &Worker{
		opts: opts, engine: engine, q: q, registry: registry, creds: creds, log: log.With("worker_id", opts.ID), metrics: m,
		validate: workflow.ValidateQueueMessage, sem: make(chan struct{}, opts.Concurrency), tasks: map[uuid.UUID]map[*task]struct{}{},
	}
}

var errLeaseLost = errors.New("lease lost")
var errShutdown = errors.New("worker shutting down")

// Run consumes until ctx is cancelled, then drains in-flight work for up to ShutdownGrace.
// Work still running after the grace period is abandoned without acknowledgement; its lease
// expires and the reconciler resolves it.
func (w *Worker) Run(ctx context.Context) error {
	if err := w.q.EnsureGroup(ctx, queue.StreamTasks, queue.GroupWorkers); err != nil {
		return fmt.Errorf("ensure consumer group: %w", err)
	}
	w.metrics.WorkerSlots.Set(float64(w.opts.Concurrency))
	// Task contexts outlive the consume context so that in-flight work can finish during the
	// shutdown grace period.
	taskBase, abortTasks := context.WithCancelCause(context.WithoutCancel(ctx))
	defer abortTasks(nil)
	var wg sync.WaitGroup
	go w.subscribeCancels(ctx)

	submit := func(d queue.Delivery) {
		wg.Add(1)
		go func() {
			defer wg.Done()
			defer func() { <-w.sem }()
			w.handle(taskBase, d)
		}()
	}

	lastClaim := time.Time{}
	for ctx.Err() == nil {
		// Acquire at least one slot before reading (backpressure: never read more than we can run).
		select {
		case w.sem <- struct{}{}:
		case <-ctx.Done():
			continue
		}
		free := 1
	fill:
		for free < cap(w.sem) {
			select {
			case w.sem <- struct{}{}:
				free++
			default:
				break fill
			}
		}
		var deliveries []queue.Delivery
		var err error
		if time.Since(lastClaim) > w.opts.ClaimIdle/2 {
			lastClaim = time.Now()
			deliveries, err = w.q.AutoClaim(ctx, queue.StreamTasks, queue.GroupWorkers, w.opts.ID, w.opts.ClaimIdle, int64(free))
			if err != nil && ctx.Err() == nil {
				w.log.Warn("autoclaim failed", "error", err)
			}
		}
		if len(deliveries) == 0 && ctx.Err() == nil {
			deliveries, err = w.q.Read(ctx, queue.StreamTasks, queue.GroupWorkers, w.opts.ID, int64(free), w.opts.BlockTimeout)
			if err != nil && ctx.Err() == nil {
				w.log.Warn("read failed", "error", err)
				time.Sleep(time.Second)
			}
		}
		for i := range free {
			if i < len(deliveries) {
				submit(deliveries[i])
			} else {
				<-w.sem // release unused slots
			}
		}
	}

	done := make(chan struct{})
	go func() { wg.Wait(); close(done) }()
	select {
	case <-done:
	case <-time.After(w.opts.ShutdownGrace):
		w.log.Warn("shutdown grace elapsed; abandoning in-flight attempts to lease recovery")
		abortTasks(errShutdown)
		<-done
	}
	return nil
}

func (w *Worker) subscribeCancels(ctx context.Context) {
	sub := w.q.R.Subscribe(ctx, queue.ChannelCancel)
	defer func() { _ = sub.Close() }()
	ch := sub.Channel()
	for {
		select {
		case <-ctx.Done():
			return
		case msg, ok := <-ch:
			if !ok {
				return
			}
			id, err := uuid.Parse(msg.Payload)
			if err != nil {
				continue
			}
			// The notification is only a hint: the task's heartbeat re-reads stop_reason from the
			// database before cancelling anything.
			w.mu.Lock()
			for t := range w.tasks[id] {
				select {
				case t.poke <- struct{}{}:
				default:
				}
			}
			w.mu.Unlock()
		}
	}
}

func (w *Worker) handle(base context.Context, d queue.Delivery) {
	ack := func() {
		if err := w.q.Ack(context.WithoutCancel(base), queue.StreamTasks, queue.GroupWorkers, d.ID); err != nil {
			w.log.Warn("ack failed", "message_id", d.ID, "error", err)
		}
	}
	msg, err := queue.ParseMessage(d.Payload, w.validate)
	if err != nil || msg.Type != queue.TypeNodeDispatch || msg.NodeExecutionID == nil {
		reason := "invalid-message"
		if err == nil {
			reason = "wrong-message-type"
		}
		w.deadLetter(base, d, reason)
		ack()
		return
	}
	if d.DeliveryCount > w.opts.MaxDeliveries {
		w.deadLetter(base, d, "delivery-budget-exceeded")
		ack()
		return
	}

	ctx, span := observability.Tracer().Start(base, "worker.node", observability.LinkFrom(msg.TraceParent)...)
	defer span.End()
	span.SetAttributes(attribute.String("flowforge.execution_id", msg.ExecutionID.String()), attribute.String("flowforge.node_execution_id", msg.NodeExecutionID.String()))

	outcome, claim, err := w.engine.ClaimNode(ctx, msg.ExecutionID, *msg.NodeExecutionID, w.opts.ID, w.opts.LeaseDuration)
	if err != nil {
		w.log.Error("claim failed; message left pending for redelivery", "execution_id", msg.ExecutionID, "error", err)
		w.metrics.MessagesHandled.WithLabelValues(msg.Type, "error").Inc()
		return
	}
	switch outcome {
	case orchestration.ClaimObsolete:
		w.metrics.MessagesHandled.WithLabelValues(msg.Type, "obsolete").Inc()
		ack()
		return
	case orchestration.ClaimBackpressure:
		w.metrics.MessagesHandled.WithLabelValues(msg.Type, "backpressure").Inc()
		return // stays pending; redelivered via XAUTOCLAIM after ClaimIdle
	}
	span.SetAttributes(attribute.String("flowforge.node_id", claim.NodeID), attribute.String("flowforge.node_type", claim.NodeType), attribute.Int("flowforge.attempt", int(claim.Attempt)))
	log := w.log.With("execution_id", claim.ExecutionID, "workspace_id", claim.WorkspaceID, "node_id", claim.NodeID, "attempt", claim.Attempt)

	if completed := w.execute(ctx, claim, log); !completed {
		return // abandoned (shutdown) or completion could not be recorded: lease recovery resolves it
	}
	if w.opts.Faults.WorkerCrashAfterCommitBeforeAck {
		w.crashOnce.Do(func() {
			log.Error("FAULT INJECTION: exiting after completion commit, before XACK")
			os.Exit(3)
		})
	}
	w.metrics.MessagesHandled.WithLabelValues(msg.Type, "completed").Inc()
	ack()
}

// execute runs the handler and records the fenced outcome. It returns false when nothing was
// recorded and the message must not be acknowledged.
func (w *Worker) execute(ctx context.Context, claim *orchestration.Claim, log *slog.Logger) bool {
	taskCtx, cancel := context.WithCancelCause(ctx)
	defer cancel(nil)
	t := &task{claim: claim, cancel: cancel, poke: make(chan struct{}, 1)}
	w.register(t)
	defer w.unregister(t)
	w.metrics.WorkerActiveTasks.Inc()
	defer w.metrics.WorkerActiveTasks.Dec()

	hbDone := make(chan struct{})
	hbStopped := make(chan struct{})
	go func() {
		defer close(hbStopped)
		w.heartbeat(taskCtx, t, hbDone, log)
	}()

	result, failure := w.runHandler(taskCtx, claim, log)
	close(hbDone)
	<-hbStopped

	if w.opts.Faults.WorkerStallBeforeComplete > 0 {
		// Fires only for the first completion after process start: that attempt's lease expires
		// (heartbeats already stopped), is recovered and retried; its late result is then fenced out.
		// CompareAndSwap (not sync.Once) so concurrent attempts are never blocked behind the stall.
		if w.stalled.CompareAndSwap(false, true) {
			log.Error("FAULT INJECTION: stalling before fenced completion", "duration", w.opts.Faults.WorkerStallBeforeComplete)
			time.Sleep(w.opts.Faults.WorkerStallBeforeComplete)
		}
	}
	if errors.Is(context.Cause(taskCtx), errShutdown) {
		return false
	}
	outcome := w.outcome(claim, result, failure)
	for attempt := 1; attempt <= 5; attempt++ {
		stale, err := w.engine.CompleteNode(context.WithoutCancel(ctx), claim, outcome)
		if err == nil {
			if stale {
				log.Warn("stale_result_discarded", "state", outcome.State, "fencing_token", claim.FencingToken)
			} else {
				log.Info("node attempt finished", "state", outcome.State)
			}
			return true
		}
		log.Error("recording node result failed", "error", err, "try", attempt)
		time.Sleep(time.Duration(attempt) * 500 * time.Millisecond)
	}
	return false
}

func (w *Worker) heartbeat(ctx context.Context, t *task, done <-chan struct{}, log *slog.Logger) {
	ticker := time.NewTicker(w.opts.HeartbeatInterval)
	defer ticker.Stop()
	for {
		select {
		case <-done:
			return
		case <-ctx.Done():
			return
		case <-ticker.C:
		case <-t.poke:
		}
		stop, lost, err := w.engine.RenewLease(ctx, t.claim.NodeExecutionID, t.claim.FencingToken, w.opts.LeaseDuration)
		switch {
		case err != nil:
			log.Warn("lease renewal failed", "error", err)
		case lost:
			log.Warn("lease lost; cancelling handler")
			t.cancel(errLeaseLost)
			return
		case stop != nil:
			log.Info("execution stopping; cancelling handler", "reason", *stop)
			t.cancel(nodes.ErrStopRequested)
			return
		}
	}
}

func (w *Worker) runHandler(ctx context.Context, claim *orchestration.Claim, log *slog.Logger) (res *nodes.Result, failure *nodes.Failure) {
	defer func() {
		if r := recover(); r != nil {
			log.Error("node handler panicked", "panic", fmt.Sprint(r), "stack", string(debug.Stack()))
			res, failure = nil, &nodes.Failure{Class: nodes.Permanent, Code: "internal-error", Message: "the node handler failed unexpectedly"}
		}
	}()
	handler, ok := w.registry.Lookup(claim.Node.Type, claim.Node.TypeVersion)
	if !ok {
		return nil, &nodes.Failure{Class: nodes.Permanent, Code: "unsupported-node", Message: "this worker cannot execute " + claim.Node.Type}
	}
	req, err := w.buildRequest(ctx, claim, log)
	if err != nil {
		return nil, &nodes.Failure{Class: nodes.Retryable, Code: "input-unavailable", Message: "could not load node inputs"}
	}
	hctx, cancel := context.WithTimeout(ctx, nodeTimeout(claim.Node))
	defer cancel()
	r, err := handler.Execute(hctx, req)
	if err != nil {
		var f *nodes.Failure
		if errors.As(err, &f) {
			if f.Class != nodes.Cancelled && errors.Is(context.Cause(ctx), nodes.ErrStopRequested) {
				f = &nodes.Failure{Class: nodes.Cancelled, Code: "cancelled", Message: "the execution stopped while the node was running"}
			}
			return nil, f
		}
		return nil, &nodes.Failure{Class: nodes.Permanent, Code: "internal-error", Message: "node handler error"}
	}
	return r, nil
}

func nodeTimeout(n *workflow.Node) time.Duration {
	if n.TimeoutMs != nil {
		return time.Duration(*n.TimeoutMs) * time.Millisecond
	}
	if t, ok := workflow.LookupNodeType(n.Type, n.TypeVersion); ok && t.DefaultTimeoutMs > 0 {
		return time.Duration(t.DefaultTimeoutMs) * time.Millisecond
	}
	return 30 * time.Second
}

func (w *Worker) buildRequest(ctx context.Context, claim *orchestration.Claim, log *slog.Logger) (*nodes.Request, error) {
	rows, err := w.engine.NodeOutputs(ctx, claim.ExecutionID)
	if err != nil {
		return nil, err
	}
	ancestors := workflow.DefinitionAncestors(claim.Definition)[claim.NodeID]
	scope := &expr.Scope{Nodes: map[string]any{}, Vars: claim.Definition.Variables()}
	byID := map[string]any{}
	states := map[string]string{}
	for _, r := range rows {
		states[r.NodeID] = r.State
		var v any
		if len(r.Output) > 0 {
			if err := json.Unmarshal(r.Output, &v); err != nil {
				return nil, err
			}
		}
		byID[r.NodeID] = v
		n, _ := claim.Definition.NodeByID(r.NodeID)
		if n != nil && workflow.IsTriggerType(n.Type) {
			scope.Trigger = v
		}
		// Only successful ancestors are visible; anything else resolves as a missing value.
		if ancestors[r.NodeID] && r.State == orchestration.NodeSucceeded {
			scope.Nodes[r.NodeID] = v
		}
	}
	var inputs []nodes.Input
	for _, e := range claim.Definition.Edges {
		if e.Target == claim.NodeID {
			inputs = append(inputs, nodes.Input{NodeID: e.Source, State: states[e.Source], Output: byID[e.Source]})
		}
	}
	return &nodes.Request{
		ExecutionID: claim.ExecutionID, NodeExecutionID: claim.NodeExecutionID, WorkspaceID: claim.WorkspaceID,
		Node: claim.Node, Attempt: int(claim.Attempt), Scope: scope, Inputs: inputs, Credentials: w.creds,
		MaxOutputBytes: w.opts.MaxOutputBytes, Log: log,
	}, nil
}

// outcome maps a handler result to the durable state (execution-semantics.md §8.3 table).
func (w *Worker) outcome(claim *orchestration.Claim, res *nodes.Result, f *nodes.Failure) orchestration.Outcome {
	if f == nil && res != nil {
		out, err := json.Marshal(res.Output)
		if err == nil && len(out) <= w.opts.MaxOutputBytes {
			return orchestration.Outcome{State: orchestration.NodeSucceeded, Output: out, AttemptStat: "SUCCEEDED", LogEvent: res.LogEvent}
		}
		f = &nodes.Failure{Class: nodes.Permanent, Code: "output-too-large", Message: fmt.Sprintf("node output exceeds %d bytes", w.opts.MaxOutputBytes)}
	}
	if f == nil {
		f = &nodes.Failure{Class: nodes.Permanent, Code: "internal-error", Message: "handler returned no result"}
	}
	nodeErr := &orchestration.NodeError{Code: f.Code, Message: f.Message, Details: f.Details}
	attemptsRemain := claim.Attempt < claim.MaxAttempts
	idempotent := workflow.IsIdempotent(claim.Node)
	retryOrFinal := func(class string) orchestration.Outcome {
		final := orchestration.NodeFailed
		stat := "FAILED"
		if f.Timeout {
			final, stat = orchestration.NodeTimedOut, "TIMED_OUT"
		}
		if attemptsRemain {
			delay := workflow.RetryDelay(claim.Node.RetryPolicy, int(claim.Attempt), f.RetryAfter, nil)
			return orchestration.Outcome{State: orchestration.NodeRetryWait, Error: nodeErr, ErrorClass: class, RetryDelay: delay, AttemptStat: stat}
		}
		return orchestration.Outcome{State: final, Error: nodeErr, ErrorClass: class, AttemptStat: stat}
	}
	switch f.Class {
	case nodes.Cancelled:
		return orchestration.Outcome{State: orchestration.NodeCancelled, Error: nodeErr, ErrorClass: "cancelled", AttemptStat: "CANCELLED"}
	case nodes.Retryable:
		return retryOrFinal("retryable")
	case nodes.Ambiguous:
		if idempotent {
			return retryOrFinal("ambiguous")
		}
		nodeErr.Message += " — the side effect may or may not have happened; FlowForge will not repeat it automatically"
		return orchestration.Outcome{State: orchestration.NodeOutcomeUnknown, Error: nodeErr, ErrorClass: "ambiguous", AttemptStat: "OUTCOME_UNKNOWN"}
	default:
		return orchestration.Outcome{State: orchestration.NodeFailed, Error: nodeErr, ErrorClass: "permanent", AttemptStat: "FAILED"}
	}
}

func (w *Worker) register(t *task) {
	w.mu.Lock()
	defer w.mu.Unlock()
	m := w.tasks[t.claim.ExecutionID]
	if m == nil {
		m = map[*task]struct{}{}
		w.tasks[t.claim.ExecutionID] = m
	}
	m[t] = struct{}{}
}

func (w *Worker) unregister(t *task) {
	w.mu.Lock()
	defer w.mu.Unlock()
	if m := w.tasks[t.claim.ExecutionID]; m != nil {
		delete(m, t)
		if len(m) == 0 {
			delete(w.tasks, t.claim.ExecutionID)
		}
	}
}

func (w *Worker) deadLetter(ctx context.Context, d queue.Delivery, reason string) {
	w.metrics.DeadLetters.WithLabelValues(queue.StreamTasks, reason).Inc()
	if err := w.engine.DeadLetter(context.WithoutCancel(ctx), queue.StreamTasks, queue.GroupWorkers, d, reason); err != nil {
		w.log.Error("dead-letter insert failed", "message_id", d.ID, "error", err)
	}
	w.log.Warn("message dead-lettered", "message_id", d.ID, "reason", reason, "delivery_count", d.DeliveryCount)
}
