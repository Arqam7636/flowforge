package orchestration

import (
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"sort"
	"time"

	"github.com/google/uuid"

	"flowforge/services/engine/internal/persistence/dbq"
	"flowforge/services/engine/internal/workflow"
)

// graphState is the in-memory view of one execution's node and edge rows. Mutations are
// tracked and written back at the end of the transaction with state-conditional updates.
type graphState struct {
	def      *workflow.Definition
	nodes    map[string]*nodeRow
	order    []string // node ids sorted for deterministic processing
	edges    []*edgeRow
	outgoing map[string][]*edgeRow
	incoming map[string][]*edgeRow
}

type nodeRow struct {
	dbq.ListNodeExecutionsRow
	origState string
	// hops are intermediate states entered after origState within this transaction (e.g.
	// PENDING → READY → WAITING). They are written in order so every persisted step is a legal
	// transition of the database-enforced state machine.
	hops    []string
	changed bool
	node    *workflow.Node
	typ     *workflow.NodeType
}

type edgeRow struct {
	dbq.ListExecutionEdgesRow
	changed bool
}

func (e *Engine) loadGraph(t *execTx) (*graphState, error) {
	def, err := e.definition(t.ctx, t.q, t.ex.WorkflowVersionID, t.ex.WorkspaceID)
	if err != nil {
		return nil, err
	}
	rows, err := t.q.ListNodeExecutions(t.ctx, t.ex.ID)
	if err != nil {
		return nil, fmt.Errorf("list nodes: %w", err)
	}
	edges, err := t.q.ListExecutionEdges(t.ctx, t.ex.ID)
	if err != nil {
		return nil, fmt.Errorf("list edges: %w", err)
	}
	g := &graphState{def: def, nodes: map[string]*nodeRow{}, outgoing: map[string][]*edgeRow{}, incoming: map[string][]*edgeRow{}}
	for _, r := range rows {
		n, ok := def.NodeByID(r.NodeID)
		if !ok {
			return nil, fmt.Errorf("node %q missing from definition", r.NodeID)
		}
		typ, _ := workflow.LookupNodeType(n.Type, n.TypeVersion)
		g.nodes[r.NodeID] = &nodeRow{ListNodeExecutionsRow: r, origState: r.State, node: n, typ: typ}
		g.order = append(g.order, r.NodeID)
	}
	sort.Strings(g.order)
	for _, r := range edges {
		er := &edgeRow{ListExecutionEdgesRow: r}
		g.edges = append(g.edges, er)
		g.outgoing[r.SourceNodeID] = append(g.outgoing[r.SourceNodeID], er)
		g.incoming[r.TargetNodeID] = append(g.incoming[r.TargetNodeID], er)
	}
	return g, nil
}

// persist writes back every changed node and edge.
func (g *graphState) persist(t *execTx) error {
	for _, id := range g.order {
		n := g.nodes[id]
		if !n.changed {
			continue
		}
		expected := n.origState
		for _, hop := range n.hops {
			rows, err := t.q.SaveNodeExecution(t.ctx, dbq.SaveNodeExecutionParams{
				ID: n.ID, ExpectedState: expected, NewState: hop, ReadyAt: n.ReadyAt, DispatchedAt: n.DispatchedAt,
				NextAttemptAt: n.NextAttemptAt, StartedAt: n.StartedAt, PropagatedAt: nil,
			})
			if err != nil {
				return fmt.Errorf("save node %s (%s): %w", id, hop, err)
			}
			if rows != 1 {
				return fmt.Errorf("node %s changed concurrently (expected %s)", id, expected)
			}
			expected = hop
		}
		rows, err := t.q.SaveNodeExecution(t.ctx, dbq.SaveNodeExecutionParams{
			ID: n.ID, ExpectedState: expected, NewState: n.State, ReadyAt: n.ReadyAt, DispatchedAt: n.DispatchedAt,
			NextAttemptAt: n.NextAttemptAt, StartedAt: n.StartedAt, FinishedAt: n.FinishedAt, Output: n.Output,
			Error: n.Error, PropagatedAt: n.PropagatedAt,
		})
		if err != nil {
			return fmt.Errorf("save node %s: %w", id, err)
		}
		if rows != 1 {
			// Impossible while holding the execution lock unless an invariant was broken; abort
			// the transaction so the message is retried against fresh state.
			return fmt.Errorf("node %s changed concurrently (expected %s)", id, expected)
		}
		n.origState, n.hops, n.changed = n.State, nil, false
	}
	for _, e := range g.edges {
		if e.changed {
			if err := t.q.UpdateEdgeState(t.ctx, dbq.UpdateEdgeStateParams{ExecutionID: t.ex.ID, EdgeID: e.EdgeID, State: e.State}); err != nil {
				return fmt.Errorf("update edge %s: %w", e.EdgeID, err)
			}
			e.changed = false
		}
	}
	return nil
}

func (n *nodeRow) set(state string) {
	if n.State != n.origState && n.State != state {
		n.hops = append(n.hops, n.State)
	}
	n.State = state
	n.changed = true
}

// advance implements execution-semantics.md §7.2 (plus due timers and deadlines, §7.3) for a
// locked RUNNING/CANCELLING execution.
func (e *Engine) advance(t *execTx, g *graphState) error {
	if IsTerminalExecution(t.ex.Status) || t.ex.Status == StatusQueued {
		return nil
	}
	now := t.now

	// Timers: due retries become READY again; due delays complete.
	for _, id := range g.order {
		n := g.nodes[id]
		if n.NextAttemptAt == nil || n.NextAttemptAt.After(now) {
			continue
		}
		switch n.State {
		case NodeRetryWait:
			if t.ex.StopReason != nil {
				continue // cancelled below
			}
			n.set(NodeReady)
			n.ReadyAt = ptrTime(now)
			n.DispatchedAt = nil
			n.NextAttemptAt = nil
			if err := t.event("node.ready", id, n.Attempt+1, map[string]any{"reason": "retry"}); err != nil {
				return err
			}
		case NodeWaiting:
			if t.ex.StopReason != nil {
				continue
			}
			delayed := int64(0)
			if n.ReadyAt != nil {
				delayed = now.Sub(*n.ReadyAt).Milliseconds()
			}
			out, _ := json.Marshal(map[string]any{"delayedMs": delayed, "resumedAt": now.UTC().Format(time.RFC3339Nano)})
			n.set(NodeSucceeded)
			n.Output = out
			n.FinishedAt = ptrTime(now)
			n.NextAttemptAt = nil
			if err := t.event("node.succeeded", id, 0, map[string]any{"state": NodeSucceeded}); err != nil {
				return err
			}
		}
	}

	// Workflow deadline.
	if t.ex.StopReason == nil && t.ex.DeadlineAt != nil && !t.ex.DeadlineAt.After(now) {
		if err := e.setStop(t, StatusTimedOut, errorJSON("workflow-timeout", "the workflow deadline passed", nil)); err != nil {
			return err
		}
	}

	// Propagate / activate until fixpoint. Each iteration either resolves at least one node or
	// stops, so the loop is bounded by the number of nodes.
	for iter := 0; iter <= len(g.order)+1; iter++ {
		progress := false
		for _, id := range g.order {
			n := g.nodes[id]
			if !IsTerminalNode(n.State) || n.PropagatedAt != nil {
				continue
			}
			selected := selectedHandles(n)
			for _, edge := range g.outgoing[id] {
				if edge.State != "UNRESOLVED" {
					continue
				}
				if n.State == NodeSucceeded && selected[edge.SourceHandle] {
					edge.State = "ACTIVE"
				} else {
					edge.State = "INACTIVE"
				}
				edge.changed = true
			}
			n.PropagatedAt = ptrTime(now)
			n.changed = true
			progress = true
			if (n.State == NodeFailed || n.State == NodeTimedOut || n.State == NodeOutcomeUnknown) && t.ex.StopReason == nil {
				msg := fmt.Sprintf("node %q ended in %s", id, n.State)
				var nodeErr map[string]any
				if len(n.Error) > 0 && json.Unmarshal(n.Error, &nodeErr) == nil {
					if m, ok := nodeErr["message"].(string); ok {
						msg = fmt.Sprintf("node %q ended in %s: %s", id, n.State, m)
					}
				}
				if err := e.setStop(t, StatusFailed, errorJSON("node-failed", msg, map[string]any{"nodeId": id, "nodeState": n.State})); err != nil {
					return err
				}
			}
		}

		if t.ex.StopReason != nil {
			for _, id := range g.order {
				n := g.nodes[id]
				switch n.State {
				case NodePending, NodeReady, NodeRetryWait, NodeWaiting:
					n.set(NodeCancelled)
					n.FinishedAt = ptrTime(now)
					n.NextAttemptAt = nil
					n.Error = errorJSON("cancelled", "execution stopped: "+*t.ex.StopReason, nil)
					if err := t.event("node.cancelled", id, 0, map[string]any{"state": NodeCancelled, "reason": *t.ex.StopReason}); err != nil {
						return err
					}
					progress = true
				}
			}
		} else {
			for _, id := range g.order {
				n := g.nodes[id]
				if n.State != NodePending {
					continue
				}
				in := g.incoming[id]
				resolved, active := true, 0
				for _, edge := range in {
					switch edge.State {
					case "UNRESOLVED":
						resolved = false
					case "ACTIVE":
						active++
					}
				}
				if !resolved || len(in) == 0 {
					continue
				}
				if active > 0 {
					n.set(NodeReady)
					n.ReadyAt = ptrTime(now)
					if err := t.event("node.ready", id, 0, nil); err != nil {
						return err
					}
				} else {
					n.set(NodeSkipped)
					n.FinishedAt = ptrTime(now)
					if err := t.event("node.skipped", id, 0, map[string]any{"state": NodeSkipped}); err != nil {
						return err
					}
				}
				progress = true
			}
		}
		if !progress {
			break
		}
	}

	// Dispatch ready work within the per-execution parallelism limit.
	repass := false
	if t.ex.StopReason == nil {
		limit := g.def.MaxParallelNodes()
		if e.cfg.MaxParallelNodes > 0 && limit > e.cfg.MaxParallelNodes {
			limit = e.cfg.MaxParallelNodes
		}
		inFlight := 0
		for _, n := range g.nodes {
			if n.State == NodeRunning || (n.State == NodeReady && n.DispatchedAt != nil) {
				inFlight++
			}
		}
		for _, id := range g.order {
			n := g.nodes[id]
			if n.State != NodeReady || n.DispatchedAt != nil {
				continue
			}
			if n.node.Type == "delay" {
				d, _ := n.node.Config["durationMs"].(float64)
				delay := time.Duration(d) * time.Millisecond
				if e.cfg.MaxDelay > 0 && delay > e.cfg.MaxDelay {
					// Public demo profile: long delays are refused instead of occupying state.
					n.set(NodeFailed)
					n.FinishedAt = ptrTime(now)
					n.Error = errorJSON("delay-too-long", fmt.Sprintf("delays longer than %s are not allowed in this deployment", e.cfg.MaxDelay), nil)
					if err := t.event("node.failed", id, 0, map[string]any{"state": NodeFailed, "error": map[string]any{"code": "delay-too-long"}}); err != nil {
						return err
					}
					repass = true
					continue
				}
				resume := now.Add(delay)
				n.set(NodeWaiting)
				n.NextAttemptAt = ptrTime(resume)
				n.StartedAt = ptrTime(now)
				if err := t.event("node.waiting", id, 0, map[string]any{"state": NodeWaiting, "resumeAt": resume.UTC().Format(time.RFC3339Nano)}); err != nil {
					return err
				}
				continue
			}
			if inFlight >= limit {
				continue
			}
			n.DispatchedAt = ptrTime(now)
			n.changed = true
			nodeExecID := n.ID
			if err := t.outbox("node.dispatch", &nodeExecID, int(n.Attempt)+1); err != nil {
				return err
			}
			inFlight++
		}
	}

	if repass {
		// A node became terminal during dispatch; run the resolution pass again (bounded: the
		// node is now terminal and cannot trigger another repass).
		return e.advance(t, g)
	}

	// Finalize once nothing is running and the graph is resolved (or a stop was requested).
	running, allTerminal := 0, true
	for _, n := range g.nodes {
		if n.State == NodeRunning {
			running++
		}
		if !IsTerminalNode(n.State) {
			allTerminal = false
		}
	}
	if running == 0 && (allTerminal || t.ex.StopReason != nil) {
		final := StatusSucceeded
		if t.ex.StopReason != nil {
			final = *t.ex.StopReason
		}
		if err := e.finish(t, final); err != nil {
			return err
		}
	}
	if err := g.persist(t); err != nil {
		return err
	}
	return nil
}

func selectedHandles(n *nodeRow) map[string]bool {
	out := map[string]bool{}
	if n.State != NodeSucceeded || n.typ == nil {
		return out
	}
	if n.node.Type == "condition" {
		var o struct {
			Result bool `json:"result"`
		}
		_ = json.Unmarshal(n.Output, &o)
		if o.Result {
			out["true"] = true
		} else {
			out["false"] = true
		}
		return out
	}
	for _, h := range n.typ.SourceHandles {
		out[h] = true
	}
	return out
}

// setStop records the first stop reason (write-once) and signals running nodes.
func (e *Engine) setStop(t *execTx, reason string, errJSON []byte) error {
	if t.ex.StopReason != nil {
		return nil
	}
	t.ex.StopReason = ptrString(reason)
	if t.ex.Error == nil {
		t.ex.Error = errJSON
	}
	t.eff.broadcastCancel = true
	t.markDirty()
	return t.event("execution.stopping", "", 0, map[string]any{"reason": reason})
}

func (e *Engine) finish(t *execTx, status string) error {
	if IsTerminalExecution(t.ex.Status) {
		return nil
	}
	t.ex.Status = status
	t.ex.FinishedAt = ptrTime(t.now)
	t.markDirty()
	var dur time.Duration
	if t.ex.StartedAt != nil {
		dur = t.now.Sub(*t.ex.StartedAt)
	}
	t.eff.finished = &finishedInfo{status: status, duration: dur}
	evt := map[string]string{
		StatusSucceeded: "execution.succeeded", StatusFailed: "execution.failed",
		StatusCancelled: "execution.cancelled", StatusTimedOut: "execution.timed_out",
	}[status]
	payload := map[string]any{"status": status, "durationMs": dur.Milliseconds()}
	if t.ex.Error != nil && status != StatusSucceeded {
		var errObj map[string]any
		if json.Unmarshal(t.ex.Error, &errObj) == nil {
			payload["error"] = errObj
		}
	}
	return t.event(evt, "", 0, payload)
}

// Start implements execution-semantics.md §7.1.
func (e *Engine) Start(ctx context.Context, id uuid.UUID) error {
	return e.start(ctx, id, false)
}

func (e *Engine) start(ctx context.Context, id uuid.UUID, skipLocked bool) error {
	return e.withExecution(ctx, id, skipLocked, func(t *execTx) error {
		if t.ex.Status != StatusQueued {
			return nil // duplicate or obsolete start
		}
		if !t.ex.QueueExpiresAt.After(t.now) {
			t.ex.Status = StatusTimedOut
			t.ex.FinishedAt = ptrTime(t.now)
			t.ex.Error = errorJSON("queue-timeout", "the execution waited in the queue longer than the configured limit", nil)
			t.eff.finished = &finishedInfo{status: StatusTimedOut}
			t.markDirty()
			return t.event("execution.timed_out", "", 0, map[string]any{"status": StatusTimedOut, "reason": "queue-timeout"})
		}

		// Distributed concurrency limits, enforced in the database so they hold across replicas.
		if err := t.q.AdvisoryXactLock(t.ctx, globalStartLockKey); err != nil {
			return err
		}
		wsLimit, err := t.q.LockWorkspaceLimits(t.ctx, t.ex.WorkspaceID)
		if err != nil {
			return fmt.Errorf("lock workspace: %w", err)
		}
		running, err := t.q.CountRunningExecutionsInWorkspace(t.ctx, t.ex.WorkspaceID)
		if err != nil {
			return err
		}
		if running >= int64(wsLimit) {
			return nil // stays QUEUED; the reconciler retries
		}
		global, err := t.q.CountRunningExecutionsGlobal(t.ctx)
		if err != nil {
			return err
		}
		if e.cfg.GlobalMaxRunning > 0 && global >= e.cfg.GlobalMaxRunning {
			return nil
		}

		def, err := e.definition(t.ctx, t.q, t.ex.WorkflowVersionID, t.ex.WorkspaceID)
		if err != nil {
			var ide *InvalidDefinitionError
			if errors.As(err, &ide) {
				t.ex.Status = StatusFailed
				t.ex.FinishedAt = ptrTime(t.now)
				t.ex.Error = errorJSON("invalid-definition", ide.Error(), nil)
				t.eff.finished = &finishedInfo{status: StatusFailed}
				t.markDirty()
				return t.event("execution.failed", "", 0, map[string]any{"status": StatusFailed, "error": map[string]any{"code": "invalid-definition"}})
			}
			return err
		}

		now := t.now
		var triggerID string
		nodeParams := make([]dbq.CopyNodeExecutionsParams, 0, len(def.Nodes))
		for i := range def.Nodes {
			n := &def.Nodes[i]
			typ, _ := workflow.LookupNodeType(n.Type, n.TypeVersion)
			p := dbq.CopyNodeExecutionsParams{
				ExecutionID: t.ex.ID, WorkspaceID: t.ex.WorkspaceID, NodeID: n.ID, NodeType: n.Type,
				TypeVersion: int32(n.TypeVersion), State: NodePending, MaxAttempts: int32(n.MaxAttempts()),
			}
			if typ != nil && typ.IsTrigger() {
				triggerID = n.ID
				p.State = NodeSucceeded
				p.Output = t.ex.TriggerInput
				p.StartedAt, p.FinishedAt, p.ReadyAt = ptrTime(now), ptrTime(now), ptrTime(now)
			}
			nodeParams = append(nodeParams, p)
		}
		if _, err := t.q.CopyNodeExecutions(t.ctx, nodeParams); err != nil {
			return fmt.Errorf("insert node executions: %w", err)
		}
		if len(def.Edges) > 0 {
			edgeParams := make([]dbq.CopyExecutionEdgesParams, 0, len(def.Edges))
			for _, ed := range def.Edges {
				edgeParams = append(edgeParams, dbq.CopyExecutionEdgesParams{
					ExecutionID: t.ex.ID, EdgeID: ed.ID, SourceNodeID: ed.Source, SourceHandle: ed.SourceHandle,
					TargetNodeID: ed.Target, State: "UNRESOLVED",
				})
			}
			if _, err := t.q.CopyExecutionEdges(t.ctx, edgeParams); err != nil {
				return fmt.Errorf("insert edges: %w", err)
			}
		}
		t.ex.Status = StatusRunning
		t.ex.StartedAt = ptrTime(now)
		t.ex.DeadlineAt = ptrTime(now.Add(time.Duration(def.TimeoutMs()) * time.Millisecond))
		t.markDirty()
		if err := t.event("execution.started", "", 0, map[string]any{"status": StatusRunning, "deadlineAt": t.ex.DeadlineAt.UTC().Format(time.RFC3339Nano)}); err != nil {
			return err
		}
		if triggerID != "" {
			if err := t.event("node.succeeded", triggerID, 0, map[string]any{"state": NodeSucceeded}); err != nil {
				return err
			}
		}
		g, err := e.loadGraph(t)
		if err != nil {
			return err
		}
		return e.advance(t, g)
	})
}

// globalStartLockKey serializes execution starts so the global running limit is exact.
const globalStartLockKey int64 = 0x466c6f77466f7267 // "FlowForg"

// Advance implements execution-semantics.md §7.2; it is idempotent.
func (e *Engine) Advance(ctx context.Context, id uuid.UUID) error {
	return e.advanceExecution(ctx, id, false, false)
}

func (e *Engine) advanceExecution(ctx context.Context, id uuid.UUID, skipLocked, touch bool) error {
	return e.withExecution(ctx, id, skipLocked, func(t *execTx) error {
		if t.ex.Status != StatusRunning && t.ex.Status != StatusCancelling {
			return nil
		}
		t.touch = touch
		g, err := e.loadGraph(t)
		if err != nil {
			return err
		}
		return e.advance(t, g)
	})
}

// Cancel handles execution.cancel: resolve what can be resolved and signal running workers.
func (e *Engine) Cancel(ctx context.Context, id uuid.UUID) error {
	return e.withExecution(ctx, id, false, func(t *execTx) error {
		if t.ex.Status != StatusRunning && t.ex.Status != StatusCancelling {
			return nil
		}
		if t.ex.StopReason != nil {
			t.eff.broadcastCancel = true
		}
		g, err := e.loadGraph(t)
		if err != nil {
			return err
		}
		return e.advance(t, g)
	})
}
