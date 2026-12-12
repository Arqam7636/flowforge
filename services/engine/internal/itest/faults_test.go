//go:build integration

package itest

import (
	"testing"
	"time"

	"flowforge/services/engine/internal/config"
)

// worker.stall_before_complete: attempt 1 stalls past its lease with heartbeats stopped; the
// reconciler recovers the node, the same worker completes attempt 2, and attempt 1's late
// result is discarded by fencing.
func TestFaultStallBeforeCompleteIsFencedOut(t *testing.T) {
	e := newEnv(t)
	e.startOrchestrator("o1")
	opts := e.wopts
	opts.LeaseDuration = time.Second
	opts.HeartbeatInterval = 300 * time.Millisecond
	opts.Faults = config.Faults{WorkerStallBeforeComplete: 3 * time.Second}
	e.startWorkerWith("staller", opts)
	id := e.run(e.publish(e.workspace(10), `{"schemaVersion":1,"nodes":[
	 {"id":"trigger","type":"manual_trigger","typeVersion":1,"config":{}},
	 {"id":"call","type":"http_request","typeVersion":1,"config":{"method":"GET","url":"http://{{FIX}}/a"},"retryPolicy":{"maxAttempts":3,"initialDelayMs":100,"jitter":"none"}}],
	 "edges":[{"id":"e1","source":"trigger","target":"call","sourceHandle":"out","targetHandle":"in"}]}`), nil)
	e.waitStatus(id, 20*time.Second, "SUCCEEDED")
	time.Sleep(3 * time.Second) // the stalled attempt finishes and tries to complete
	if n := e.count(`SELECT count(*) FROM node_attempts WHERE execution_id=$1 AND status='ABANDONED' AND attempt=1`, id); n != 1 {
		t.Fatalf("attempt 1 not abandoned")
	}
	if n := e.count(`SELECT count(*) FROM node_attempts WHERE execution_id=$1 AND status='SUCCEEDED' AND attempt=2`, id); n != 1 {
		rows, _ := e.db.Pool.Query(e.ctx, `SELECT attempt, status, worker_id FROM node_attempts WHERE execution_id=$1 ORDER BY attempt`, id)
		for rows.Next() {
			var a int
			var s, w string
			_ = rows.Scan(&a, &s, &w)
			t.Logf("attempt %d %s %s", a, s, w)
		}
		t.Fatalf("attempt 2 did not succeed")
	}
	if st := e.nodeStates(id)["call"]; st != "SUCCEEDED" {
		t.Fatalf("state %s", st)
	}
}
