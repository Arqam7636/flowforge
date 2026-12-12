//go:build integration

package itest

import (
	"testing"
	"time"
)

const sequentialWF = `{"schemaVersion":1,"nodes":[
 {"id":"trigger","type":"manual_trigger","typeVersion":1,"config":{}},
 {"id":"fetch","type":"http_request","typeVersion":1,"config":{"method":"GET","url":"http://{{FIX}}/customers/{{ $trigger.body.customerId }}"}},
 {"id":"shape","type":"transform","typeVersion":1,"config":{"output":{"email":"{{ $nodes.fetch.output.body.email }}","upper":{"$upper":"{{ $nodes.fetch.output.body.name }}"}}}},
 {"id":"log","type":"log","typeVersion":1,"config":{"message":"customer {{ $nodes.shape.output.email }}","fields":{"token":"secret-value","n":1}}}],
 "edges":[{"id":"e1","source":"trigger","target":"fetch","sourceHandle":"out","targetHandle":"in"},
 {"id":"e2","source":"fetch","target":"shape","sourceHandle":"out","targetHandle":"in"},
 {"id":"e3","source":"shape","target":"log","sourceHandle":"out","targetHandle":"in"}]}`

func TestSequentialWorkflow(t *testing.T) {
	e := newEnv(t)
	e.startOrchestrator("o1")
	e.startWorker("w1")
	w := e.publish(e.workspace(10), sequentialWF)
	id := e.run(w, map[string]any{"customerId": 42})
	e.waitStatus(id, 15*time.Second, "SUCCEEDED")

	if got := e.output(id, "shape"); got["email"] != "customer42@example.test" || got["upper"] != "CUSTOMER 42" {
		t.Fatalf("transform output %v", got)
	}
	log := e.output(id, "log")
	if log["message"] != "customer customer42@example.test" {
		t.Fatalf("log output %v", log)
	}
	if f := log["fields"].(map[string]any); f["token"] != "[REDACTED]" {
		t.Fatalf("log fields not redacted: %v", f)
	}
	for n, s := range e.nodeStates(id) {
		if s != "SUCCEEDED" {
			t.Fatalf("node %s %s", n, s)
		}
	}
	e.assertEventLog(id)
	if n := e.count(`SELECT count(*) FROM execution_events WHERE execution_id=$1 AND type='node.log'`, id); n != 1 {
		t.Fatalf("node.log events = %d", n)
	}
}

func TestParallelBranchesOverlapAndMerge(t *testing.T) {
	e := newEnv(t)
	e.startOrchestrator("o1")
	e.startWorker("w1")
	w := e.publish(e.workspace(10), `{"schemaVersion":1,"nodes":[
	 {"id":"trigger","type":"manual_trigger","typeVersion":1,"config":{}},
	 {"id":"a","type":"http_request","typeVersion":1,"config":{"method":"GET","url":"http://{{FIX}}/slow?ms=700"}},
	 {"id":"b","type":"http_request","typeVersion":1,"config":{"method":"GET","url":"http://{{FIX}}/slow?ms=700"}},
	 {"id":"c","type":"http_request","typeVersion":1,"config":{"method":"GET","url":"http://{{FIX}}/slow?ms=700"}},
	 {"id":"join","type":"merge","typeVersion":1,"config":{}}],
	 "edges":[{"id":"e1","source":"trigger","target":"c","sourceHandle":"out","targetHandle":"in"},
	 {"id":"e2","source":"trigger","target":"a","sourceHandle":"out","targetHandle":"in"},
	 {"id":"e3","source":"trigger","target":"b","sourceHandle":"out","targetHandle":"in"},
	 {"id":"e4","source":"c","target":"join","sourceHandle":"out","targetHandle":"in"},
	 {"id":"e5","source":"a","target":"join","sourceHandle":"out","targetHandle":"in"},
	 {"id":"e6","source":"b","target":"join","sourceHandle":"out","targetHandle":"in"}]}`)
	id := e.run(w, map[string]any{})
	e.waitStatus(id, 15*time.Second, "SUCCEEDED")

	// Concurrency evidence: the latest start precedes the earliest finish of the three branches.
	var latestStart, earliestFinish time.Time
	if err := e.db.Pool.QueryRow(e.ctx, `SELECT max(started_at), min(finished_at) FROM node_attempts WHERE execution_id=$1 AND node_id IN ('a','b','c')`, id).Scan(&latestStart, &earliestFinish); err != nil {
		t.Fatal(err)
	}
	if !latestStart.Before(earliestFinish) {
		t.Fatalf("branches did not overlap: latest start %v, earliest finish %v", latestStart, earliestFinish)
	}
	t.Logf("overlap window: %v", earliestFinish.Sub(latestStart))
	branches := e.output(id, "join")["branches"].([]any)
	var order []string
	for _, b := range branches {
		order = append(order, b.(map[string]any)["node"].(string))
	}
	if len(order) != 3 || order[0] != "a" || order[1] != "b" || order[2] != "c" {
		t.Fatalf("merge order %v, want [a b c]", order)
	}
	e.assertEventLog(id)
}

func TestConditionSkipsBranchAndMergeDoesNotDeadlock(t *testing.T) {
	e := newEnv(t)
	e.startOrchestrator("o1")
	e.startWorker("w1")
	w := e.publish(e.workspace(10), `{"schemaVersion":1,"nodes":[
	 {"id":"trigger","type":"manual_trigger","typeVersion":1,"config":{}},
	 {"id":"check","type":"condition","typeVersion":1,"config":{"condition":{"left":"{{ $trigger.body.amount }}","op":"gt","right":100}}},
	 {"id":"big","type":"log","typeVersion":1,"config":{"message":"big"}},
	 {"id":"big_more","type":"log","typeVersion":1,"config":{"message":"big more"}},
	 {"id":"small","type":"log","typeVersion":1,"config":{"message":"small"}},
	 {"id":"join","type":"merge","typeVersion":1,"config":{}},
	 {"id":"after","type":"transform","typeVersion":1,"config":{"output":{"n":{"$length":"{{ $nodes.join.output.branches }}"}}}}],
	 "edges":[{"id":"e1","source":"trigger","target":"check","sourceHandle":"out","targetHandle":"in"},
	 {"id":"e2","source":"check","target":"big","sourceHandle":"true","targetHandle":"in"},
	 {"id":"e3","source":"big","target":"big_more","sourceHandle":"out","targetHandle":"in"},
	 {"id":"e4","source":"check","target":"small","sourceHandle":"false","targetHandle":"in"},
	 {"id":"e5","source":"big_more","target":"join","sourceHandle":"out","targetHandle":"in"},
	 {"id":"e6","source":"small","target":"join","sourceHandle":"out","targetHandle":"in"},
	 {"id":"e7","source":"join","target":"after","sourceHandle":"out","targetHandle":"in"}]}`)
	id := e.run(w, map[string]any{"amount": 5})
	e.waitStatus(id, 15*time.Second, "SUCCEEDED")
	st := e.nodeStates(id)
	if st["big"] != "SKIPPED" || st["big_more"] != "SKIPPED" || st["small"] != "SUCCEEDED" || st["join"] != "SUCCEEDED" || st["after"] != "SUCCEEDED" {
		t.Fatalf("states %v", st)
	}
	join := e.output(id, "join")
	if sk := join["skipped"].([]any); len(sk) != 1 || sk[0] != "big_more" {
		t.Fatalf("merge skipped %v", join)
	}
	if e.output(id, "after")["n"].(float64) != 1 {
		t.Fatalf("after %v", e.output(id, "after"))
	}

	// All-inactive inputs: a merge whose every branch is skipped is itself skipped.
	w2 := e.publish(e.workspace(10), `{"schemaVersion":1,"nodes":[
	 {"id":"trigger","type":"manual_trigger","typeVersion":1,"config":{}},
	 {"id":"check","type":"condition","typeVersion":1,"config":{"condition":{"left":1,"op":"eq","right":2}}},
	 {"id":"x","type":"log","typeVersion":1,"config":{"message":"x"}},
	 {"id":"y","type":"log","typeVersion":1,"config":{"message":"y"}},
	 {"id":"join","type":"merge","typeVersion":1,"config":{}}],
	 "edges":[{"id":"e1","source":"trigger","target":"check","sourceHandle":"out","targetHandle":"in"},
	 {"id":"e2","source":"check","target":"x","sourceHandle":"true","targetHandle":"in"},
	 {"id":"e3","source":"check","target":"y","sourceHandle":"true","targetHandle":"in"},
	 {"id":"e4","source":"x","target":"join","sourceHandle":"out","targetHandle":"in"},
	 {"id":"e5","source":"y","target":"join","sourceHandle":"out","targetHandle":"in"}]}`)
	id2 := e.run(w2, nil)
	e.waitStatus(id2, 15*time.Second, "SUCCEEDED")
	if st := e.nodeStates(id2); st["join"] != "SKIPPED" {
		t.Fatalf("states %v", st)
	}
}

func TestDraftEditsDoNotAffectPublishedVersions(t *testing.T) {
	e := newEnv(t)
	w := e.publish(e.workspace(10), sequentialWF)
	if _, err := e.db.Pool.Exec(e.ctx, `UPDATE workflow_versions SET definition='{}' WHERE id=$1`, w.versionID); err == nil {
		t.Fatal("published version was mutable")
	}
}
