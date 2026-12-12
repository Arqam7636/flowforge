//go:build integration

package itest

import (
	"bufio"
	"context"
	"database/sql"
	"fmt"
	"net"
	"os"
	"strings"
	"sync"
	"testing"
	"time"

	"github.com/google/uuid"
	"github.com/pressly/goose/v3"

	"flowforge/services/engine/internal/nodes"
)

const scheduleWF = `{"schemaVersion":1,"nodes":[
 {"id":"trigger","type":"schedule_trigger","typeVersion":1,"config":{"cron":"* * * * *","timezone":"Europe/Berlin"}},
 {"id":"log","type":"log","typeVersion":1,"config":{"message":"tick {{ $trigger.scheduledFor }}"}}],
 "edges":[{"id":"e1","source":"trigger","target":"log","sourceHandle":"out","targetHandle":"in"}]}`

func (e *env) schedule(w wf, policy string, nextFire *time.Time) uuid.UUID {
	var id uuid.UUID
	if err := e.db.Pool.QueryRow(e.ctx, `INSERT INTO workflow_schedules (workspace_id, workflow_id, cron_expression, timezone, missed_run_policy, next_fire_at)
		VALUES ($1,$2,'* * * * *','Europe/Berlin',$3,$4) RETURNING id`, w.workspaceID, w.workflowID, policy, nextFire).Scan(&id); err != nil {
		e.t.Fatal(err)
	}
	return id
}

func TestSchedulerPlansAndDeduplicatesAcrossReplicas(t *testing.T) {
	e := newEnv(t)
	w := e.publish(e.workspace(10), scheduleWF)
	sid := e.schedule(w, "catch_up_one", nil)

	// Planning computes the next minute boundary in the schedule's timezone.
	if _, err := e.scheduler().Tick(e.ctx); err != nil {
		t.Fatal(err)
	}
	var next time.Time
	_ = e.db.Pool.QueryRow(e.ctx, `SELECT next_fire_at FROM workflow_schedules WHERE id=$1`, sid).Scan(&next)
	if next.IsZero() || next.Second() != 0 || time.Until(next) > time.Minute {
		t.Fatalf("next_fire_at=%v", next)
	}

	// Make it due now and fire it from many concurrent scheduler instances.
	due := time.Now().Add(-time.Second).Truncate(time.Second)
	_, _ = e.db.Pool.Exec(e.ctx, `UPDATE workflow_schedules SET next_fire_at=$2 WHERE id=$1`, sid, due)
	var wg sync.WaitGroup
	var mu sync.Mutex
	total := 0
	for i := 0; i < 8; i++ {
		wg.Add(1)
		go func() {
			defer wg.Done()
			n, err := e.scheduler().Tick(context.Background())
			if err != nil {
				t.Error(err)
			}
			mu.Lock()
			total += n
			mu.Unlock()
		}()
	}
	wg.Wait()
	if total != 1 {
		t.Fatalf("fired %d times", total)
	}
	if n := e.count(`SELECT count(*) FROM executions WHERE schedule_id=$1`, sid); n != 1 {
		t.Fatalf("executions=%d", n)
	}
	if n := e.count(`SELECT count(*) FROM scheduled_occurrences WHERE schedule_id=$1 AND outcome='started'`, sid); n != 1 {
		t.Fatalf("occurrences=%d", n)
	}
	if n := e.count(`SELECT count(*) FROM audit_logs WHERE actor_type='schedule'`); n != 1 {
		t.Fatalf("audit rows=%d", n)
	}
	// Re-firing the same occurrence after a "restart" is rejected by the unique key.
	_, _ = e.db.Pool.Exec(e.ctx, `UPDATE workflow_schedules SET next_fire_at=$2 WHERE id=$1`, sid, due)
	if n, _ := e.scheduler().Tick(e.ctx); n != 0 {
		t.Fatalf("duplicate occurrence fired")
	}

	// The scheduled execution runs end to end with the schedule trigger payload.
	e.startOrchestrator("o1")
	e.startWorker("w1")
	var execID uuid.UUID
	_ = e.db.Pool.QueryRow(e.ctx, `SELECT id FROM executions WHERE schedule_id=$1`, sid).Scan(&execID)
	e.waitStatus(execID, 15*time.Second, "SUCCEEDED")
	if msg := e.output(execID, "log")["message"].(string); !strings.HasPrefix(msg, "tick 20") {
		t.Fatalf("log %q", msg)
	}
}

func TestSchedulerMissedRunPolicies(t *testing.T) {
	e := newEnv(t)
	ws := e.workspace(10)
	longAgo := time.Now().Add(-3 * time.Hour).Truncate(time.Minute)
	skip := e.schedule(e.publish(ws, scheduleWF), "skip", &longAgo)
	catch := e.schedule(e.publish(ws, scheduleWF), "catch_up_one", &longAgo)
	if _, err := e.scheduler().Tick(e.ctx); err != nil {
		t.Fatal(err)
	}
	if n := e.count(`SELECT count(*) FROM executions WHERE schedule_id=$1`, skip); n != 0 {
		t.Fatalf("skip policy executed %d", n)
	}
	if n := e.count(`SELECT count(*) FROM executions WHERE schedule_id=$1`, catch); n != 1 {
		t.Fatalf("catch_up_one executed %d (must be exactly one, not one per missed minute)", n)
	}
	var scheduledFor time.Time
	_ = e.db.Pool.QueryRow(e.ctx, `SELECT scheduled_for FROM executions WHERE schedule_id=$1`, catch).Scan(&scheduledFor)
	if time.Since(scheduledFor) > 2*time.Minute {
		t.Fatalf("catch-up ran an old occurrence %v instead of the latest", scheduledFor)
	}
	for _, id := range []uuid.UUID{skip, catch} {
		var next time.Time
		_ = e.db.Pool.QueryRow(e.ctx, `SELECT next_fire_at FROM workflow_schedules WHERE id=$1`, id).Scan(&next)
		if !next.After(time.Now()) {
			t.Fatalf("next_fire_at not in the future: %v", next)
		}
	}
}

func TestSchedulerDisabledAndInvalidAndConcurrentUpdate(t *testing.T) {
	e := newEnv(t)
	ws := e.workspace(10)
	past := time.Now().Add(-time.Second)
	disabled := e.schedule(e.publish(ws, scheduleWF), "catch_up_one", &past)
	_, _ = e.db.Pool.Exec(e.ctx, `UPDATE workflow_schedules SET enabled=false WHERE id=$1`, disabled)
	invalid := e.schedule(e.publish(ws, scheduleWF), "catch_up_one", nil)
	_, _ = e.db.Pool.Exec(e.ctx, `UPDATE workflow_schedules SET timezone='Mars/Base' WHERE id=$1`, invalid)
	if _, err := e.scheduler().Tick(e.ctx); err != nil {
		t.Fatal(err)
	}
	if n := e.count(`SELECT count(*) FROM executions WHERE schedule_id=$1`, disabled); n != 0 {
		t.Fatal("disabled schedule fired")
	}
	var lastErr *string
	_ = e.db.Pool.QueryRow(e.ctx, `SELECT last_error FROM workflow_schedules WHERE id=$1`, invalid).Scan(&lastErr)
	if lastErr == nil || !strings.Contains(*lastErr, "timezone") {
		t.Fatalf("invalid timezone not reported: %v", lastErr)
	}

	// Concurrent update: the API bumps config_version and clears next_fire_at while the
	// scheduler is planning with the old version; the stale plan must not be applied.
	upd := e.schedule(e.publish(ws, scheduleWF), "catch_up_one", nil)
	var cfgVersion int32
	_ = e.db.Pool.QueryRow(e.ctx, `SELECT config_version FROM workflow_schedules WHERE id=$1`, upd).Scan(&cfgVersion)
	_, _ = e.db.Pool.Exec(e.ctx, `UPDATE workflow_schedules SET cron_expression='0 9 * * *', config_version=config_version+1 WHERE id=$1`, upd)
	rows, err := e.db.Queries().PlanSchedule(e.ctx, planParams(upd, cfgVersion))
	if err != nil || rows != 0 {
		t.Fatalf("stale plan applied: rows=%d err=%v", rows, err)
	}
}

func TestCredentialsAreDecryptedOnlyInWorkerAndNeverLeak(t *testing.T) {
	e := newEnv(t)
	e.startOrchestrator("o1")
	e.startWorker("w1")
	ws := e.workspace(10)
	secret := "tok_" + uuid.NewString()
	cred := e.credential(ws, "http_bearer", map[string]any{"token": secret})
	w := e.publish(ws, fmt.Sprintf(`{"schemaVersion":1,"nodes":[
	 {"id":"trigger","type":"manual_trigger","typeVersion":1,"config":{}},
	 {"id":"call","type":"http_request","typeVersion":1,"config":{"method":"POST","url":"http://{{FIX}}/echo","body":{"x":1},"credentialId":"%s","sendIdempotencyKey":true}},
	 {"id":"log","type":"log","typeVersion":1,"config":{"message":"auth={{ $nodes.call.output.body.headers.authorization }}","fields":{"all":"{{ $nodes.call.output }}"}}}],
	 "edges":[{"id":"e1","source":"trigger","target":"call","sourceHandle":"out","targetHandle":"in"},
	 {"id":"e2","source":"call","target":"log","sourceHandle":"out","targetHandle":"in"}]}`, cred))
	id := e.run(w, nil)
	e.waitStatus(id, 15*time.Second, "SUCCEEDED")
	headers := e.output(id, "call")["body"].(map[string]any)["headers"].(map[string]any)
	if headers["authorization"] != "Bearer [present]" || headers["idempotency-key"] == nil {
		t.Fatalf("credential/idempotency headers not sent: %v", headers)
	}
	// Scan every persisted, user-visible surface for the plaintext.
	for _, q := range []string{
		`SELECT count(*) FROM node_executions WHERE execution_id=$1 AND (output::text LIKE '%'||$2||'%' OR coalesce(error::text,'') LIKE '%'||$2||'%')`,
		`SELECT count(*) FROM execution_events WHERE execution_id=$1 AND payload::text LIKE '%'||$2||'%'`,
		`SELECT count(*) FROM node_attempts WHERE execution_id=$1 AND coalesce(error::text,'') LIKE '%'||$2||'%'`,
		`SELECT count(*) FROM outbox_events WHERE execution_id=$1 AND payload::text LIKE '%'||$2||'%'`,
	} {
		if n := e.count(q, id, secret); n != 0 {
			t.Fatalf("credential plaintext leaked via %q", q)
		}
	}
	if n := e.count(`SELECT count(*) FROM credentials WHERE id=$1 AND position(convert_to($2, 'UTF8') in ciphertext) > 0`, cred, secret); n != 0 {
		t.Fatal("credential stored in plaintext")
	}
	if n := e.count(`SELECT count(*) FROM credentials WHERE id=$1 AND last_used_at IS NOT NULL`, cred); n != 1 {
		t.Fatal("last_used_at not updated")
	}

	// A credential from another workspace cannot be used (tenant isolation), nor a revoked one.
	other := e.credential(e.workspace(10), "http_bearer", map[string]any{"token": "other"})
	_, _ = e.db.Pool.Exec(e.ctx, `UPDATE credentials SET revoked_at=now() WHERE id=$1`, cred)
	for _, c := range []uuid.UUID{other, cred} {
		x := e.run(e.publish(ws, fmt.Sprintf(`{"schemaVersion":1,"nodes":[
		 {"id":"trigger","type":"manual_trigger","typeVersion":1,"config":{}},
		 {"id":"call","type":"http_request","typeVersion":1,"config":{"method":"GET","url":"http://{{FIX}}/echo","credentialId":"%s"}}],
		 "edges":[{"id":"e1","source":"trigger","target":"call","sourceHandle":"out","targetHandle":"in"}]}`, c)), nil)
		e.waitStatus(x, 15*time.Second, "FAILED")
		var code string
		_ = e.db.Pool.QueryRow(e.ctx, `SELECT error->>'code' FROM node_executions WHERE execution_id=$1 AND node_id='call'`, x).Scan(&code)
		if code != "credential-unavailable" {
			t.Fatalf("credential %s: code %q", c, code)
		}
	}
	// Ciphertext copied into another credential row does not decrypt (AAD binding).
	_, err := e.db.Pool.Exec(e.ctx, `UPDATE credentials SET ciphertext=(SELECT ciphertext FROM credentials WHERE id=$1), nonce=(SELECT nonce FROM credentials WHERE id=$1) WHERE id=$2`, cred, other)
	if err != nil {
		t.Fatal(err)
	}
	if _, err := (credStore(e)).Resolve(e.ctx, ws, other); err == nil {
		t.Fatal("substituted ciphertext decrypted")
	}
}

func TestSSRFBlockedInsideWorkflow(t *testing.T) {
	e := newEnv(t)
	e.startOrchestrator("o1")
	e.startWorker("w1")
	w := e.publish(e.workspace(10), `{"schemaVersion":1,"nodes":[
	 {"id":"trigger","type":"manual_trigger","typeVersion":1,"config":{}},
	 {"id":"call","type":"http_request","typeVersion":1,"config":{"method":"GET","url":"{{ $trigger.body.url }}"},"retryPolicy":{"maxAttempts":3}}],
	 "edges":[{"id":"e1","source":"trigger","target":"call","sourceHandle":"out","targetHandle":"in"}]}`)
	for _, u := range []string{"http://169.254.169.254/latest/meta-data/", "http://127.0.0.1:" + strings.Split(e.fixHost, ":")[1] + "/a", "http://[::ffff:127.0.0.1]/", "file:///etc/passwd"} {
		id := e.run(w, map[string]any{"url": u})
		e.waitStatus(id, 10*time.Second, "FAILED")
		if n := e.count(`SELECT count(*) FROM node_attempts WHERE execution_id=$1`, id); n != 1 {
			t.Fatalf("%s: blocked destination retried (%d attempts)", u, n)
		}
		var code string
		_ = e.db.Pool.QueryRow(e.ctx, `SELECT error->>'code' FROM node_executions WHERE execution_id=$1 AND node_id='call'`, id).Scan(&code)
		if code != "destination-blocked" {
			t.Fatalf("%s: code %q", u, code)
		}
	}
}

// fakeSMTP is a minimal SMTP server. With dropAfterData it closes the connection after the
// message body, which makes the delivery outcome ambiguous.
func fakeSMTP(t *testing.T, dropAfterData bool) (string, *[]string) {
	ln, err := net.Listen("tcp", "127.0.0.1:0")
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() { _ = ln.Close() })
	var mu sync.Mutex
	msgs := []string{}
	go func() {
		for {
			c, err := ln.Accept()
			if err != nil {
				return
			}
			go func(c net.Conn) {
				defer func() { _ = c.Close() }()
				r := bufio.NewReader(c)
				w := func(s string) { _, _ = c.Write([]byte(s + "\r\n")) }
				w("220 fake ESMTP")
				for {
					line, err := r.ReadString('\n')
					if err != nil {
						return
					}
					cmd := strings.ToUpper(strings.TrimSpace(line))
					switch {
					case strings.HasPrefix(cmd, "EHLO"), strings.HasPrefix(cmd, "HELO"):
						w("250 fake")
					case strings.HasPrefix(cmd, "MAIL"), strings.HasPrefix(cmd, "RCPT"):
						w("250 OK")
					case cmd == "DATA":
						w("354 go ahead")
						var body strings.Builder
						for {
							l, err := r.ReadString('\n')
							if err != nil {
								return
							}
							if l == ".\r\n" {
								break
							}
							body.WriteString(l)
						}
						if dropAfterData {
							return
						}
						mu.Lock()
						msgs = append(msgs, body.String())
						mu.Unlock()
						w("250 queued")
					case cmd == "QUIT":
						w("221 bye")
						return
					default:
						w("250 OK")
					}
				}
			}(c)
		}
	}()
	return ln.Addr().String(), &msgs
}

func emailWF(retries int) string {
	return fmt.Sprintf(`{"schemaVersion":1,"nodes":[
	 {"id":"trigger","type":"manual_trigger","typeVersion":1,"config":{}},
	 {"id":"mail","type":"email_notification","typeVersion":1,"config":{"to":["{{ $trigger.body.to }}"],"subject":"Hello {{ $trigger.body.name }}","text":"Line one\n.dot line"}%s}],
	 "edges":[{"id":"e1","source":"trigger","target":"mail","sourceHandle":"out","targetHandle":"in"}]}`,
		map[bool]string{true: fmt.Sprintf(`,"retryPolicy":{"maxAttempts":%d,"initialDelayMs":100}`, retries), false: ""}[retries > 1])
}

func TestEmailDeliveryDisabledAndAmbiguous(t *testing.T) {
	e := newEnv(t)
	addr, msgs := fakeSMTP(t, false)
	host, port, _ := net.SplitHostPort(addr)
	var p int
	_, _ = fmt.Sscanf(port, "%d", &p)
	e.email = &nodes.Email{Default: nodes.SMTPSettings{Host: host, Port: p, From: "FlowForge <ff@example.test>", TLS: "none"}}
	e.startOrchestrator("o1")
	e.startWorker("w1")
	ws := e.workspace(10)
	ok := e.run(e.publish(ws, emailWF(1)), map[string]any{"to": "ada@example.test", "name": "Ada"})
	e.waitStatus(ok, 15*time.Second, "SUCCEEDED")
	if len(*msgs) != 1 || !strings.Contains((*msgs)[0], "Subject: Hello Ada") || !strings.Contains((*msgs)[0], "..dot line") {
		t.Fatalf("message not delivered correctly: %v", *msgs)
	}
	bad := e.run(e.publish(ws, emailWF(1)), map[string]any{"to": "not-an-email\r\nBcc: x@y.z", "name": "x"})
	e.waitStatus(bad, 15*time.Second, "FAILED")

	// Ambiguous: the server drops the connection after the body. Even with retries configured,
	// the email is not re-sent; the node is OUTCOME_UNKNOWN.
	e.stopAll()
	addr2, _ := fakeSMTP(t, true)
	host2, port2, _ := net.SplitHostPort(addr2)
	_, _ = fmt.Sscanf(port2, "%d", &p)
	e.email = &nodes.Email{Default: nodes.SMTPSettings{Host: host2, Port: p, From: "ff@example.test", TLS: "none"}}
	e.startOrchestrator("o2")
	e.startWorker("w2")
	amb := e.run(e.publish(ws, emailWF(3)), map[string]any{"to": "ada@example.test", "name": "Ada"})
	e.waitStatus(amb, 15*time.Second, "FAILED")
	if st := e.nodeStates(amb)["mail"]; st != "OUTCOME_UNKNOWN" {
		t.Fatalf("state %s", st)
	}
	if n := e.count(`SELECT count(*) FROM node_attempts WHERE execution_id=$1`, amb); n != 1 {
		t.Fatalf("ambiguous email retried: %d", n)
	}

	// Disabled (demo mode): permanent error, no SMTP connection attempted.
	e.stopAll()
	e.email = &nodes.Email{Disabled: true, Default: nodes.SMTPSettings{Host: "192.0.2.1", Port: 25}}
	e.startOrchestrator("o3")
	e.startWorker("w3")
	dis := e.run(e.publish(ws, emailWF(3)), map[string]any{"to": "ada@example.test", "name": "Ada"})
	e.waitStatus(dis, 15*time.Second, "FAILED")
	var code string
	_ = e.db.Pool.QueryRow(e.ctx, `SELECT error->>'code' FROM node_executions WHERE execution_id=$1 AND node_id='mail'`, dis).Scan(&code)
	if code != "email-disabled" || e.count(`SELECT count(*) FROM node_attempts WHERE execution_id=$1`, dis) != 1 {
		t.Fatalf("disabled email: code %q", code)
	}
}

func TestDemoDelayCap(t *testing.T) {
	e := newEnv(t)
	e.cfg.MaxDelay = time.Minute
	e.startOrchestrator("o1")
	e.startWorker("w1")
	id := e.run(e.publish(e.workspace(10), `{"schemaVersion":1,"nodes":[
	 {"id":"trigger","type":"manual_trigger","typeVersion":1,"config":{}},
	 {"id":"wait","type":"delay","typeVersion":1,"config":{"durationMs":3600000}}],
	 "edges":[{"id":"e1","source":"trigger","target":"wait","sourceHandle":"out","targetHandle":"in"}]}`), nil)
	e.waitStatus(id, 10*time.Second, "FAILED")
	var code string
	_ = e.db.Pool.QueryRow(e.ctx, `SELECT error->>'code' FROM node_executions WHERE execution_id=$1 AND node_id='wait'`, id).Scan(&code)
	if code != "delay-too-long" {
		t.Fatalf("code %q", code)
	}
}

func TestRetentionNeverTouchesActiveExecutions(t *testing.T) {
	e := newEnv(t)
	e.startOrchestrator("o1")
	e.startWorker("w1")
	ws := e.workspace(10)
	done := e.run(e.publish(ws, sequentialWF), map[string]any{"customerId": 1})
	e.waitStatus(done, 15*time.Second, "SUCCEEDED")
	e.stopAll()
	active := e.run(e.publish(ws, sequentialWF), map[string]any{"customerId": 2})
	// Age both far beyond retention.
	_, _ = e.db.Pool.Exec(e.ctx, `ALTER TABLE executions DISABLE TRIGGER executions_transition_guard`)
	_, _ = e.db.Pool.Exec(e.ctx, `UPDATE executions SET finished_at = finished_at - interval '90 days', created_at = created_at - interval '90 days'`)
	_, _ = e.db.Pool.Exec(e.ctx, `ALTER TABLE executions ENABLE TRIGGER executions_transition_guard`)
	totals, err := e.maintenance().RunRetention(e.ctx)
	if err != nil {
		t.Fatal(err)
	}
	if totals["executions"] != 1 {
		t.Fatalf("deleted %d executions", totals["executions"])
	}
	if n := e.count(`SELECT count(*) FROM executions WHERE id=$1`, active); n != 1 {
		t.Fatal("active execution deleted")
	}
	if n := e.count(`SELECT count(*) FROM execution_events WHERE execution_id=$1`, done); n != 0 {
		t.Fatal("events of deleted execution remain")
	}
	e.maintenance().RefreshStats(e.ctx)
}

// Migrations apply from empty, roll back fully and re-apply (reproducibility).
func TestMigrationsRoundTrip(t *testing.T) {
	db, err := sql.Open("pgx", dbURL)
	if err != nil {
		t.Fatal(err)
	}
	defer func() { _ = db.Close() }()
	if _, err := db.Exec(`CREATE DATABASE migrations_roundtrip`); err != nil {
		t.Fatal(err)
	}
	other, err := sql.Open("pgx", strings.Replace(dbURL, "/flowforge?", "/migrations_roundtrip?", 1))
	if err != nil {
		t.Fatal(err)
	}
	defer func() { _ = other.Close() }()
	p, err := goose.NewProvider(goose.DialectPostgres, other, os.DirFS(migrationsDir()))
	if err != nil {
		t.Fatal(err)
	}
	ctx := context.Background()
	if _, err := p.Up(ctx); err != nil {
		t.Fatalf("up: %v", err)
	}
	if _, err := p.DownTo(ctx, 0); err != nil {
		t.Fatalf("down: %v", err)
	}
	if _, err := p.Up(ctx); err != nil {
		t.Fatalf("re-up: %v", err)
	}
	v, _ := p.GetDBVersion(ctx)
	if v < 3 {
		t.Fatalf("version %d", v)
	}
}
