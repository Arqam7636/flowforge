//go:build integration

package itest

import (
	"context"
	"fmt"
	"sync"
	"testing"
	"time"

	"github.com/google/uuid"
	"github.com/redis/go-redis/v9"

	"flowforge/services/engine/internal/orchestration"
	"flowforge/services/engine/internal/queue"
)

func retryWF(failures int, maxAttempts int) string {
	return fmt.Sprintf(`{"schemaVersion":1,"nodes":[
	 {"id":"trigger","type":"manual_trigger","typeVersion":1,"config":{}},
	 {"id":"call","type":"http_request","typeVersion":1,"config":{"method":"GET","url":"http://{{FIX}}/flaky?key={{ $trigger.body.key }}&failures=%d"},
	  "retryPolicy":{"maxAttempts":%d,"initialDelayMs":1500,"maxDelayMs":1500,"jitter":"none"}},
	 {"id":"log","type":"log","typeVersion":1,"config":{"message":"done after {{ $nodes.call.output.body.call }}"}}],
	 "edges":[{"id":"e1","source":"trigger","target":"call","sourceHandle":"out","targetHandle":"in"},
	 {"id":"e2","source":"call","target":"log","sourceHandle":"out","targetHandle":"in"}]}`, failures, maxAttempts)
}

// Retries are durable: with every process stopped while the node waits in RETRY_WAIT, freshly
// started processes still perform the retry at the persisted time.
func TestRetrySurvivesRestart(t *testing.T) {
	e := newEnv(t)
	stopO := e.startOrchestrator("o1")
	stopW := e.startWorker("w1")
	w := e.publish(e.workspace(10), retryWF(2, 3))
	id := e.run(w, map[string]any{"key": uuid.NewString()})
	e.waitNodeState(id, "call", 10*time.Second, "RETRY_WAIT")
	stopW()
	stopO()
	var next time.Time
	_ = e.db.Pool.QueryRow(e.ctx, `SELECT next_attempt_at FROM node_executions WHERE execution_id=$1 AND node_id='call'`, id).Scan(&next)
	if next.IsZero() {
		t.Fatal("retry time not persisted")
	}
	time.Sleep(500 * time.Millisecond)
	e.startOrchestrator("o2")
	e.startWorker("w2")
	e.waitStatus(id, 20*time.Second, "SUCCEEDED")
	if n := e.count(`SELECT count(*) FROM node_attempts WHERE execution_id=$1 AND node_id='call'`, id); n != 3 {
		t.Fatalf("attempts=%d want 3", n)
	}
	if n := e.count(`SELECT count(*) FROM execution_events WHERE execution_id=$1 AND type='node.retry_scheduled'`, id); n != 2 {
		t.Fatalf("retry events=%d", n)
	}
	e.assertEventLog(id)
}

func TestRetriesExhaustedAndPermanentErrors(t *testing.T) {
	e := newEnv(t)
	e.startOrchestrator("o1")
	e.startWorker("w1")
	ws := e.workspace(10)
	exhausted := e.run(e.publish(ws, retryWF(5, 2)), map[string]any{"key": uuid.NewString()})
	e.waitStatus(exhausted, 20*time.Second, "FAILED")
	if st := e.nodeStates(exhausted); st["call"] != "FAILED" || st["log"] != "CANCELLED" {
		t.Fatalf("states %v", st)
	}
	if n := e.count(`SELECT count(*) FROM node_attempts WHERE execution_id=$1`, exhausted); n != 2 {
		t.Fatalf("attempts=%d want 2", n)
	}

	// A 404 is permanent: one attempt despite maxAttempts=5.
	permanent := e.run(e.publish(ws, `{"schemaVersion":1,"nodes":[
	 {"id":"trigger","type":"manual_trigger","typeVersion":1,"config":{}},
	 {"id":"call","type":"http_request","typeVersion":1,"config":{"method":"GET","url":"http://{{FIX}}/status/404"},"retryPolicy":{"maxAttempts":5,"initialDelayMs":100}}],
	 "edges":[{"id":"e1","source":"trigger","target":"call","sourceHandle":"out","targetHandle":"in"}]}`), nil)
	e.waitStatus(permanent, 10*time.Second, "FAILED")
	if n := e.count(`SELECT count(*) FROM node_attempts WHERE execution_id=$1`, permanent); n != 1 {
		t.Fatalf("permanent error retried: attempts=%d", n)
	}
	var code string
	_ = e.db.Pool.QueryRow(e.ctx, `SELECT error->>'code' FROM executions WHERE id=$1`, permanent).Scan(&code)
	if code != "node-failed" {
		t.Fatalf("execution error code %q", code)
	}
}

func TestDelaySurvivesRestart(t *testing.T) {
	e := newEnv(t)
	stopO := e.startOrchestrator("o1")
	e.startWorker("w1")
	w := e.publish(e.workspace(10), `{"schemaVersion":1,"nodes":[
	 {"id":"trigger","type":"manual_trigger","typeVersion":1,"config":{}},
	 {"id":"wait","type":"delay","typeVersion":1,"config":{"durationMs":2000}},
	 {"id":"log","type":"log","typeVersion":1,"config":{"message":"woke"}}],
	 "edges":[{"id":"e1","source":"trigger","target":"wait","sourceHandle":"out","targetHandle":"in"},
	 {"id":"e2","source":"wait","target":"log","sourceHandle":"out","targetHandle":"in"}]}`)
	id := e.run(w, nil)
	e.waitNodeState(id, "wait", 10*time.Second, "WAITING")
	stopO() // no process holds the timer while it is pending
	time.Sleep(2500 * time.Millisecond)
	if st := e.nodeStates(id)["wait"]; st != "WAITING" {
		t.Fatalf("delay progressed without an orchestrator: %s", st)
	}
	e.startOrchestrator("o2")
	e.waitStatus(id, 10*time.Second, "SUCCEEDED")
	if d := e.output(id, "wait")["delayedMs"].(float64); d < 2000 {
		t.Fatalf("delayedMs=%v", d)
	}
}

// Duplicate dispatch messages never produce a second execution of the node.
func TestDuplicateDispatchMessages(t *testing.T) {
	e := newEnv(t)
	e.startOrchestrator("o1")
	key := uuid.NewString()
	w := e.publish(e.workspace(10), fmt.Sprintf(`{"schemaVersion":1,"nodes":[
	 {"id":"trigger","type":"manual_trigger","typeVersion":1,"config":{}},
	 {"id":"hit","type":"http_request","typeVersion":1,"config":{"method":"POST","url":"http://{{FIX}}/sequence?key=%s","body":{"a":1}}}],
	 "edges":[{"id":"e1","source":"trigger","target":"hit","sourceHandle":"out","targetHandle":"in"}]}`, key))
	id := e.run(w, nil)
	e.waitNodeState(id, "hit", 10*time.Second, "READY")
	// Wait for the relay to publish, then duplicate the dispatch entry many times.
	var payload string
	deadline := time.Now().Add(5 * time.Second)
	for payload == "" && time.Now().Before(deadline) {
		msgs, _ := e.rq.R.XRange(e.ctx, queue.StreamTasks, "-", "+").Result()
		for _, m := range msgs {
			payload, _ = m.Values["m"].(string)
		}
		time.Sleep(50 * time.Millisecond)
	}
	if payload == "" {
		t.Fatal("dispatch never published")
	}
	for i := 0; i < 20; i++ {
		e.rq.R.XAdd(e.ctx, &redis.XAddArgs{Stream: queue.StreamTasks, Values: map[string]any{"m": payload}})
	}
	e.startWorker("w1")
	e.startWorker("w2")
	e.waitStatus(id, 15*time.Second, "SUCCEEDED")
	time.Sleep(time.Second) // let duplicates drain
	if n := e.count(`SELECT count(*) FROM node_attempts WHERE execution_id=$1`, id); n != 1 {
		t.Fatalf("node attempts=%d want 1", n)
	}
	if c := e.fixtureGet("/sequence/count?key=" + key)["count"].(float64); c != 1 {
		t.Fatalf("side effect executed %v times", c)
	}
	if n := e.count(`SELECT count(*) FROM execution_events WHERE execution_id=$1 AND type='node.succeeded' AND node_id='hit'`, id); n != 1 {
		t.Fatalf("duplicate success events: %d", n)
	}
}

// A worker that lost its lease is fenced out: its late result is discarded and cannot
// overwrite the state written by the recovery path and a newer worker.
func TestStaleWorkerIsFencedOut(t *testing.T) {
	e := newEnv(t)
	e.startOrchestrator("o1")
	w := e.publish(e.workspace(10), `{"schemaVersion":1,"nodes":[
	 {"id":"trigger","type":"manual_trigger","typeVersion":1,"config":{}},
	 {"id":"call","type":"http_request","typeVersion":1,"config":{"method":"GET","url":"http://{{FIX}}/a"},"retryPolicy":{"maxAttempts":3,"initialDelayMs":100,"jitter":"none"}}],
	 "edges":[{"id":"e1","source":"trigger","target":"call","sourceHandle":"out","targetHandle":"in"}]}`)
	id := e.run(w, nil)
	e.waitNodeState(id, "call", 10*time.Second, "READY")
	var nodeExecID uuid.UUID
	_ = e.db.Pool.QueryRow(e.ctx, `SELECT id FROM node_executions WHERE execution_id=$1 AND node_id='call'`, id).Scan(&nodeExecID)

	eng := e.engine()
	outcome, stale, err := eng.ClaimNode(e.ctx, id, nodeExecID, "stale-worker", time.Second)
	if err != nil || outcome != orchestration.ClaimAcquired {
		t.Fatalf("claim: %v %v", outcome, err)
	}
	// The stale worker pauses beyond its lease; the reconciler recovers the node and a healthy
	// worker completes it.
	e.startWorker("healthy")
	e.waitStatus(id, 15*time.Second, "SUCCEEDED")
	discarded, err := eng.CompleteNode(e.ctx, stale, orchestration.Outcome{State: "FAILED", AttemptStat: "FAILED", Error: &orchestration.NodeError{Code: "late", Message: "late result"}})
	if err != nil || !discarded {
		t.Fatalf("stale completion not fenced: discarded=%v err=%v", discarded, err)
	}
	if st := e.nodeStates(id)["call"]; st != "SUCCEEDED" {
		t.Fatalf("stale worker overwrote state: %s", st)
	}
	var abandoned int
	_ = e.db.Pool.QueryRow(e.ctx, `SELECT count(*) FROM node_attempts WHERE node_execution_id=$1 AND status='ABANDONED'`, nodeExecID).Scan(&abandoned)
	if abandoned != 1 {
		t.Fatalf("abandoned attempts=%d", abandoned)
	}
	if n := e.count(`SELECT count(*) FROM execution_events WHERE execution_id=$1 AND type='recovery.lease_expired'`, id); n != 1 {
		t.Fatalf("recovery events=%d", n)
	}
}

// A non-idempotent operation whose worker disappears is never repeated automatically.
func TestLeaseExpiryOnNonIdempotentNodeIsOutcomeUnknown(t *testing.T) {
	e := newEnv(t)
	e.startOrchestrator("o1")
	w := e.publish(e.workspace(10), `{"schemaVersion":1,"nodes":[
	 {"id":"trigger","type":"manual_trigger","typeVersion":1,"config":{}},
	 {"id":"charge","type":"http_request","typeVersion":1,"config":{"method":"POST","url":"http://{{FIX}}/echo","body":{"amount":10}},"retryPolicy":{"maxAttempts":3}}],
	 "edges":[{"id":"e1","source":"trigger","target":"charge","sourceHandle":"out","targetHandle":"in"}]}`)
	id := e.run(w, nil)
	e.waitNodeState(id, "charge", 10*time.Second, "READY")
	var nodeExecID uuid.UUID
	_ = e.db.Pool.QueryRow(e.ctx, `SELECT id FROM node_executions WHERE execution_id=$1 AND node_id='charge'`, id).Scan(&nodeExecID)
	if o, _, err := e.engine().ClaimNode(e.ctx, id, nodeExecID, "crashed-worker", time.Second); err != nil || o != orchestration.ClaimAcquired {
		t.Fatalf("claim %v %v", o, err)
	}
	e.waitStatus(id, 15*time.Second, "FAILED")
	if st := e.nodeStates(id)["charge"]; st != "OUTCOME_UNKNOWN" {
		t.Fatalf("state %s", st)
	}
	if n := e.count(`SELECT count(*) FROM node_attempts WHERE execution_id=$1`, id); n != 1 {
		t.Fatalf("non-idempotent node was retried: attempts=%d", n)
	}
}

// Losing every Redis message does not strand durable work: the reconciler redispatches.
func TestRedisMessageLossRecovered(t *testing.T) {
	e := newEnv(t)
	e.startOrchestrator("o1")
	w := e.publish(e.workspace(10), sequentialWF)
	id := e.run(w, map[string]any{"customerId": 7})
	e.waitNodeState(id, "fetch", 10*time.Second, "READY")
	time.Sleep(300 * time.Millisecond) // let the relay publish the dispatch
	if err := e.rq.R.FlushAll(e.ctx).Err(); err != nil {
		t.Fatal(err)
	}
	e.startWorker("w1")
	e.waitStatus(id, 20*time.Second, "SUCCEEDED")
	if n := e.count(`SELECT count(*) FROM execution_events WHERE execution_id=$1 AND type='recovery.redispatched'`, id); n < 1 {
		t.Fatalf("expected a recorded redispatch")
	}
}

func TestQueuedExecutionStartsWithoutStartMessage(t *testing.T) {
	e := newEnv(t)
	w := e.publish(e.workspace(10), sequentialWF)
	id := e.run(w, map[string]any{"customerId": 3})
	// Drop the outbox row so no start message ever exists.
	if _, err := e.db.Pool.Exec(e.ctx, `DELETE FROM outbox_events WHERE execution_id=$1`, id); err != nil {
		t.Fatal(err)
	}
	e.startOrchestrator("o1")
	e.startWorker("w1")
	e.waitStatus(id, 20*time.Second, "SUCCEEDED")
}

// A relay that crashes after XADD but before marking rows published republishes them; the
// duplicate start message is harmless.
func TestOutboxRepublishAfterCrashIsHarmless(t *testing.T) {
	e := newEnv(t)
	w := e.publish(e.workspace(10), sequentialWF)
	id := e.run(w, map[string]any{"customerId": 9})
	q := e.db.Queries()
	relayID := "crashed-relay"
	rows, err := q.ClaimOutboxBatch(e.ctx, claimParams(relayID))
	if err != nil || len(rows) != 1 {
		t.Fatalf("claim %v %v", rows, err)
	}
	// Simulated crash: published to Redis, never marked.
	_ = e.rq.R.XAdd(e.ctx, &redis.XAddArgs{Stream: queue.StreamOrchestrator, Values: map[string]any{"m": string(rows[0].Payload)}}).Err()
	time.Sleep(2100 * time.Millisecond) // claim timeout passes
	e.startOrchestrator("o1")
	e.startWorker("w1")
	e.waitStatus(id, 20*time.Second, "SUCCEEDED")
	if n := e.count(`SELECT count(*) FROM execution_events WHERE execution_id=$1 AND type='execution.started'`, id); n != 1 {
		t.Fatalf("execution started %d times", n)
	}
	if n := e.count(`SELECT count(*) FROM node_executions WHERE execution_id=$1`, id); n != 4 {
		t.Fatalf("node rows=%d", n)
	}
	if n := e.count(`SELECT publish_attempts FROM outbox_events WHERE id=$1`, rows[0].ID); n < 2 {
		t.Fatalf("row was not republished (attempts=%d)", n)
	}
}

func TestCancellation(t *testing.T) {
	e := newEnv(t)
	ws := e.workspace(10)
	slow := e.publish(ws, `{"schemaVersion":1,"nodes":[
	 {"id":"trigger","type":"manual_trigger","typeVersion":1,"config":{}},
	 {"id":"slow","type":"http_request","typeVersion":1,"config":{"method":"GET","url":"http://{{FIX}}/slow?ms=20000"},"timeoutMs":60000},
	 {"id":"after","type":"log","typeVersion":1,"config":{"message":"never"}}],
	 "edges":[{"id":"e1","source":"trigger","target":"slow","sourceHandle":"out","targetHandle":"in"},
	 {"id":"e2","source":"slow","target":"after","sourceHandle":"out","targetHandle":"in"}]}`)

	// Queued: cancelled before any process runs.
	queued := e.run(slow, nil)
	e.cancel(queued)
	if s := e.status(queued); s != "CANCELLED" {
		t.Fatalf("queued cancel → %s", s)
	}

	e.startOrchestrator("o1")
	e.startWorker("w1")
	// Running: the in-flight HTTP call is interrupted promptly.
	running := e.run(slow, nil)
	e.waitNodeState(running, "slow", 10*time.Second, "RUNNING")
	start := time.Now()
	e.cancel(running)
	e.waitStatus(running, 10*time.Second, "CANCELLED")
	if el := time.Since(start); el > 8*time.Second {
		t.Fatalf("cancellation took %v", el)
	}
	if st := e.nodeStates(running); st["slow"] != "CANCELLED" || st["after"] != "CANCELLED" {
		t.Fatalf("states %v", st)
	}
	e.assertEventLog(running)

	// During a retry wait: no further attempt is made.
	retrying := e.run(e.publish(ws, retryWF(10, 5)), map[string]any{"key": uuid.NewString()})
	e.waitNodeState(retrying, "call", 10*time.Second, "RETRY_WAIT")
	e.cancel(retrying)
	e.waitStatus(retrying, 10*time.Second, "CANCELLED")
	time.Sleep(2 * time.Second)
	if n := e.count(`SELECT count(*) FROM node_attempts WHERE execution_id=$1`, retrying); n != 1 {
		t.Fatalf("attempt after cancellation: %d", n)
	}
}

func TestWorkflowDeadlineTimesOut(t *testing.T) {
	e := newEnv(t)
	e.startOrchestrator("o1")
	e.startWorker("w1")
	w := e.publish(e.workspace(10), `{"schemaVersion":1,"settings":{"timeoutMs":1500},"nodes":[
	 {"id":"trigger","type":"manual_trigger","typeVersion":1,"config":{}},
	 {"id":"slow","type":"http_request","typeVersion":1,"config":{"method":"GET","url":"http://{{FIX}}/slow?ms=10000"},"timeoutMs":30000}],
	 "edges":[{"id":"e1","source":"trigger","target":"slow","sourceHandle":"out","targetHandle":"in"}]}`)
	id := e.run(w, nil)
	e.waitStatus(id, 15*time.Second, "TIMED_OUT")
	if st := e.nodeStates(id)["slow"]; st != "CANCELLED" {
		t.Fatalf("slow node %s", st)
	}
}

func TestNodeTimeoutRetriesThenTimesOut(t *testing.T) {
	e := newEnv(t)
	e.startOrchestrator("o1")
	e.startWorker("w1")
	w := e.publish(e.workspace(10), `{"schemaVersion":1,"nodes":[
	 {"id":"trigger","type":"manual_trigger","typeVersion":1,"config":{}},
	 {"id":"slow","type":"http_request","typeVersion":1,"config":{"method":"GET","url":"http://{{FIX}}/slow?ms=5000"},"timeoutMs":1000,"retryPolicy":{"maxAttempts":2,"initialDelayMs":100,"jitter":"none"}}],
	 "edges":[{"id":"e1","source":"trigger","target":"slow","sourceHandle":"out","targetHandle":"in"}]}`)
	id := e.run(w, nil)
	e.waitStatus(id, 15*time.Second, "FAILED")
	if st := e.nodeStates(id)["slow"]; st != "TIMED_OUT" {
		t.Fatalf("state %s", st)
	}
	if n := e.count(`SELECT count(*) FROM node_attempts WHERE execution_id=$1 AND status='TIMED_OUT'`, id); n != 2 {
		t.Fatalf("timed out attempts=%d", n)
	}
}

// Terminal states are stable: further advance calls and direct writes cannot change them.
func TestTerminalStateStability(t *testing.T) {
	e := newEnv(t)
	e.startOrchestrator("o1")
	e.startWorker("w1")
	id := e.run(e.publish(e.workspace(10), sequentialWF), map[string]any{"customerId": 1})
	e.waitStatus(id, 15*time.Second, "SUCCEEDED")
	before := e.count(`SELECT event_seq FROM executions WHERE id=$1`, id)
	eng := e.engine()
	var wg sync.WaitGroup
	for i := 0; i < 20; i++ {
		wg.Add(1)
		go func() {
			defer wg.Done()
			_ = eng.Advance(context.Background(), id)
			_ = eng.Cancel(context.Background(), id)
			_ = eng.Start(context.Background(), id)
		}()
	}
	wg.Wait()
	if after := e.count(`SELECT event_seq FROM executions WHERE id=$1`, id); after != before {
		t.Fatalf("terminal execution changed: events %d → %d", before, after)
	}
	for _, stmt := range []string{
		`UPDATE executions SET status='FAILED' WHERE id=$1`,
		`UPDATE node_executions SET state='FAILED' WHERE execution_id=$1 AND node_id='log'`,
		`UPDATE node_executions SET output='{"x":1}' WHERE execution_id=$1 AND node_id='log'`,
	} {
		if _, err := e.db.Pool.Exec(e.ctx, stmt, id); err == nil {
			t.Fatalf("terminal row rewritten by %q", stmt)
		}
	}
}

func TestManyWorkersAndOrchestrators(t *testing.T) {
	e := newEnv(t)
	for i := 0; i < 3; i++ {
		e.startOrchestrator(fmt.Sprintf("o%d", i))
	}
	for i := 0; i < 4; i++ {
		e.startWorker(fmt.Sprintf("w%d", i))
	}
	ws := e.workspace(100)
	w := e.publish(ws, `{"schemaVersion":1,"nodes":[
	 {"id":"trigger","type":"manual_trigger","typeVersion":1,"config":{}},
	 {"id":"a","type":"http_request","typeVersion":1,"config":{"method":"GET","url":"http://{{FIX}}/a"}},
	 {"id":"b","type":"http_request","typeVersion":1,"config":{"method":"GET","url":"http://{{FIX}}/b"}},
	 {"id":"c","type":"transform","typeVersion":1,"config":{"output":{"x":"{{ $trigger.body.i }}"}}},
	 {"id":"join","type":"merge","typeVersion":1,"config":{}}],
	 "edges":[{"id":"e1","source":"trigger","target":"a","sourceHandle":"out","targetHandle":"in"},
	 {"id":"e2","source":"trigger","target":"b","sourceHandle":"out","targetHandle":"in"},
	 {"id":"e3","source":"trigger","target":"c","sourceHandle":"out","targetHandle":"in"},
	 {"id":"e4","source":"a","target":"join","sourceHandle":"out","targetHandle":"in"},
	 {"id":"e5","source":"b","target":"join","sourceHandle":"out","targetHandle":"in"},
	 {"id":"e6","source":"c","target":"join","sourceHandle":"out","targetHandle":"in"}]}`)
	var ids []uuid.UUID
	for i := 0; i < 40; i++ {
		ids = append(ids, e.run(w, map[string]any{"i": i}))
	}
	for _, id := range ids {
		e.waitStatus(id, 60*time.Second, "SUCCEEDED")
		e.assertEventLog(id)
	}
	if n := e.count(`SELECT count(*) FROM node_attempts a JOIN executions x ON x.id=a.execution_id WHERE x.workspace_id=$1`, ws); n != 40*4 {
		t.Fatalf("attempts=%d want %d (each node exactly once)", n, 40*4)
	}
	if n := e.count(`SELECT count(DISTINCT worker_id) FROM node_attempts a JOIN executions x ON x.id=a.execution_id WHERE x.workspace_id=$1`, ws); n < 2 {
		t.Fatalf("work was not spread across workers (%d)", n)
	}
}

func TestWorkspaceConcurrencyLimit(t *testing.T) {
	e := newEnv(t)
	e.startOrchestrator("o1")
	e.startWorker("w1")
	ws := e.workspace(1)
	w := e.publish(ws, `{"schemaVersion":1,"nodes":[
	 {"id":"trigger","type":"manual_trigger","typeVersion":1,"config":{}},
	 {"id":"slow","type":"http_request","typeVersion":1,"config":{"method":"GET","url":"http://{{FIX}}/slow?ms=600"}}],
	 "edges":[{"id":"e1","source":"trigger","target":"slow","sourceHandle":"out","targetHandle":"in"}]}`)
	var ids []uuid.UUID
	for i := 0; i < 3; i++ {
		ids = append(ids, e.run(w, nil))
	}
	maxRunning := 0
	deadline := time.Now().Add(30 * time.Second)
	for time.Now().Before(deadline) {
		n := e.count(`SELECT count(*) FROM executions WHERE workspace_id=$1 AND status IN ('RUNNING','CANCELLING')`, ws)
		if n > maxRunning {
			maxRunning = n
		}
		if e.count(`SELECT count(*) FROM executions WHERE workspace_id=$1 AND status='SUCCEEDED'`, ws) == 3 {
			break
		}
		time.Sleep(20 * time.Millisecond)
	}
	if maxRunning != 1 {
		t.Fatalf("max concurrently running=%d, want 1", maxRunning)
	}
	for _, id := range ids {
		e.waitStatus(id, time.Second, "SUCCEEDED")
	}
}

func TestPoisonMessagesAreDeadLettered(t *testing.T) {
	e := newEnv(t)
	e.startOrchestrator("o1")
	e.startWorker("w1")
	e.rq.R.XAdd(e.ctx, &redis.XAddArgs{Stream: queue.StreamTasks, Values: map[string]any{"m": "not json"}})
	e.rq.R.XAdd(e.ctx, &redis.XAddArgs{Stream: queue.StreamOrchestrator, Values: map[string]any{"m": `{"v":1,"type":"execution.start","executionId":"bad"}`}})
	deadline := time.Now().Add(10 * time.Second)
	for time.Now().Before(deadline) && e.count(`SELECT count(*) FROM queue_dead_letters`) < 2 {
		time.Sleep(50 * time.Millisecond)
	}
	if n := e.count(`SELECT count(*) FROM queue_dead_letters`); n != 2 {
		t.Fatalf("dead letters=%d", n)
	}
	time.Sleep(300 * time.Millisecond)
	for _, s := range []string{queue.StreamTasks, queue.StreamOrchestrator} {
		group := queue.GroupWorkers
		if s == queue.StreamOrchestrator {
			group = queue.GroupOrchestrator
		}
		if p, _ := e.rq.Pending(e.ctx, s, group); p != 0 {
			t.Fatalf("%s still has %d pending", s, p)
		}
	}
}
