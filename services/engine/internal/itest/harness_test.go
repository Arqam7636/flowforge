//go:build integration

// Package itest contains integration tests that run the real orchestrator, relay, scheduler
// and worker components against real PostgreSQL and Redis containers with the real migrations.
package itest

import (
	"context"
	"crypto/aes"
	"crypto/cipher"
	"crypto/rand"
	"database/sql"
	"encoding/base64"
	"encoding/json"
	"fmt"
	"io"
	"log/slog"
	"net"
	"net/http"
	"net/http/httptest"
	"net/netip"
	"net/url"
	"os"
	"path/filepath"
	"runtime"
	"strings"
	"sync"
	"testing"
	"time"

	"github.com/google/uuid"
	"github.com/jackc/pgx/v5"
	_ "github.com/jackc/pgx/v5/stdlib"
	"github.com/pressly/goose/v3"
	"github.com/testcontainers/testcontainers-go"
	tcpostgres "github.com/testcontainers/testcontainers-go/modules/postgres"
	tcredis "github.com/testcontainers/testcontainers-go/modules/redis"

	"flowforge/services/engine/internal/credentials"
	"flowforge/services/engine/internal/execution"
	"flowforge/services/engine/internal/fixtureserver"
	"flowforge/services/engine/internal/maintenance"
	"flowforge/services/engine/internal/nodes"
	"flowforge/services/engine/internal/nodes/httpclient"
	"flowforge/services/engine/internal/observability"
	"flowforge/services/engine/internal/orchestration"
	"flowforge/services/engine/internal/persistence"
	"flowforge/services/engine/internal/persistence/dbq"
	"flowforge/services/engine/internal/queue"
	"flowforge/services/engine/internal/relay"
	"flowforge/services/engine/internal/scheduler"
	"flowforge/services/engine/internal/workflow"
)

var (
	dbURL    string
	redisURL string
	testKey  = make([]byte, 32)
	keyring  *credentials.Keyring
)

func TestMain(m *testing.M) {
	os.Exit(runMain(m))
}

func runMain(m *testing.M) int {
	ctx := context.Background()
	pg, err := tcpostgres.Run(ctx, "postgres:18.7-alpine",
		tcpostgres.WithDatabase("flowforge"), tcpostgres.WithUsername("flowforge"), tcpostgres.WithPassword("itest"),
		tcpostgres.BasicWaitStrategies())
	if err != nil {
		fmt.Fprintln(os.Stderr, "postgres container:", err)
		return 1
	}
	defer func() { _ = testcontainers.TerminateContainer(pg) }()
	rd, err := tcredis.Run(ctx, "redis:8.6.10-alpine")
	if err != nil {
		fmt.Fprintln(os.Stderr, "redis container:", err)
		return 1
	}
	defer func() { _ = testcontainers.TerminateContainer(rd) }()
	dbURL, _ = pg.ConnectionString(ctx, "sslmode=disable")
	redisURL, _ = rd.ConnectionString(ctx)
	if err := migrate(ctx); err != nil {
		fmt.Fprintln(os.Stderr, "migrate:", err)
		return 1
	}
	_, _ = rand.Read(testKey)
	keyring, err = credentials.ParseKeyring("itest:"+base64.StdEncoding.EncodeToString(testKey), "itest")
	if err != nil {
		fmt.Fprintln(os.Stderr, err)
		return 1
	}
	return m.Run()
}

func migrationsDir() string {
	_, file, _, _ := runtime.Caller(0)
	return filepath.Join(filepath.Dir(file), "..", "..", "..", "..", "database", "migrations")
}

func migrate(ctx context.Context) error {
	db, err := sql.Open("pgx", dbURL)
	if err != nil {
		return err
	}
	defer func() { _ = db.Close() }()
	p, err := goose.NewProvider(goose.DialectPostgres, db, os.DirFS(migrationsDir()))
	if err != nil {
		return err
	}
	_, err = p.Up(ctx)
	return err
}

// ---- environment ---------------------------------------------------------------------------

type env struct {
	t        *testing.T
	ctx      context.Context
	db       *persistence.DB
	rq       *queue.Client
	log      *slog.Logger
	fixtures *httptest.Server
	fixHost  string // "fixtures:<port>"
	cfg      orchestration.Config
	wopts    execution.Options
	mu       sync.Mutex
	stops    []func()
	email    *nodes.Email
}

// newEnv resets all state and returns a fresh environment. Tests run sequentially.
func newEnv(t *testing.T) *env {
	t.Helper()
	ctx, cancel := context.WithCancel(context.Background())
	db, err := persistence.Open(ctx, dbURL, 30, "itest")
	if err != nil {
		t.Fatal(err)
	}
	rq, err := queue.Connect(ctx, redisURL)
	if err != nil {
		t.Fatal(err)
	}
	if err := rq.R.FlushAll(ctx).Err(); err != nil {
		t.Fatal(err)
	}
	if _, err := db.Pool.Exec(ctx, `TRUNCATE workspaces, users, outbox_events, queue_dead_letters CASCADE`); err != nil {
		t.Fatal(err)
	}
	fix := httptest.NewServer(fixtureserver.NewHandler())
	u, _ := url.Parse(fix.URL)
	level := slog.LevelWarn
	if os.Getenv("ITEST_VERBOSE") != "" {
		level = slog.LevelDebug
	}
	e := &env{
		t: t, ctx: ctx, db: db, rq: rq, fixtures: fix, fixHost: "fixtures:" + u.Port(),
		log: slog.New(slog.NewTextHandler(os.Stderr, &slog.HandlerOptions{Level: level})),
		cfg: orchestration.Config{
			MaxParallelNodes: 8, GlobalMaxRunning: 500, WorkspaceMaxRunningNodes: 50, MaxQueueWait: time.Hour,
			RedispatchAfter: time.Second, StallAfter: 2 * time.Second, Limits: workflow.DefaultLimits, BatchSize: 100, EmailRatePerHour: 100,
		},
		wopts: execution.Options{
			Concurrency: 8, LeaseDuration: 2 * time.Second, HeartbeatInterval: 500 * time.Millisecond, ClaimIdle: time.Second,
			MaxDeliveries: 10, MaxOutputBytes: 256 * 1024, ShutdownGrace: 3 * time.Second, BlockTimeout: 200 * time.Millisecond,
		},
	}
	t.Cleanup(func() {
		e.stopAll()
		cancel()
		fix.Close()
		_ = rq.Close()
		db.Close()
	})
	return e
}

func (e *env) engine() *orchestration.Engine {
	return orchestration.New(e.db, e.rq, e.cfg, e.log, observability.NewMetrics())
}

// startOrchestrator runs relay, consumer, timers and reconciler; the returned func stops them
// (simulating a process crash: in-flight transactions roll back, nothing is acknowledged).
func (e *env) startOrchestrator(name string) func() {
	ctx, cancel := context.WithCancel(e.ctx)
	eng := e.engine()
	m := observability.NewMetrics()
	r := relay.New(relay.Options{ID: name, DatabaseURL: dbURL, BatchSize: 100, ClaimTimeout: 2 * time.Second, PollInterval: 50 * time.Millisecond}, e.db, e.rq, e.log, m)
	var wg sync.WaitGroup
	run := func(fn func()) { wg.Add(1); go func() { defer wg.Done(); fn() }() }
	run(func() { _ = r.Run(ctx) })
	run(func() {
		_ = eng.RunConsumer(ctx, e.rq, orchestration.ConsumerOptions{ID: name, Concurrency: 8, ClaimIdle: time.Second, MaxDeliveries: 10, BlockTimeout: 200 * time.Millisecond})
	})
	run(func() { loop(ctx, 100*time.Millisecond, func() { _, _ = eng.RunTimers(ctx) }) })
	run(func() { loop(ctx, 300*time.Millisecond, func() { _ = eng.Reconcile(ctx) }) })
	stop := func() { cancel(); wg.Wait() }
	e.track(stop)
	return stop
}

func (e *env) httpClient() *httpclient.Client {
	return httpclient.New(httpclient.Policy{
		AllowedHosts: []string{"fixtures"}, Resolver: fixtureResolver{}, ConnectTimeout: time.Second, MaxResponseBytes: 1 << 20,
	})
}

type fixtureResolver struct{}

func (fixtureResolver) LookupNetIP(ctx context.Context, network, host string) ([]netip.Addr, error) {
	if host == "fixtures" {
		return []netip.Addr{netip.MustParseAddr("127.0.0.1")}, nil
	}
	return net.DefaultResolver.LookupNetIP(ctx, network, host)
}

// startWorker runs one worker; the stop func cancels it (graceful) — use kill semantics by
// choosing a zero shutdown grace in wopts when a crash is wanted.
func (e *env) startWorker(name string) func() {
	return e.startWorkerWith(name, e.wopts)
}

func (e *env) startWorkerWith(name string, opts execution.Options) func() {
	ctx, cancel := context.WithCancel(e.ctx)
	opts.ID = name
	email := e.email
	if email == nil {
		email = &nodes.Email{Disabled: true}
	}
	reg := nodes.NewRegistry(&nodes.HTTPRequest{Client: e.httpClient()}, email)
	w := execution.New(opts, e.engine(), e.rq, reg, &execution.CredentialStore{DB: e.db, Keyring: keyring}, e.log.With("worker", name), observability.NewMetrics())
	done := make(chan struct{})
	go func() { defer close(done); _ = w.Run(ctx) }()
	stop := func() { cancel(); <-done }
	e.track(stop)
	return stop
}

func (e *env) track(stop func()) {
	e.mu.Lock()
	defer e.mu.Unlock()
	var once sync.Once
	e.stops = append(e.stops, func() { once.Do(stop) })
}

func (e *env) stopAll() {
	e.mu.Lock()
	stops := e.stops
	e.stops = nil
	e.mu.Unlock()
	for i := len(stops) - 1; i >= 0; i-- {
		stops[i]()
	}
}

func loop(ctx context.Context, every time.Duration, fn func()) {
	t := time.NewTicker(every)
	defer t.Stop()
	for {
		fn()
		select {
		case <-ctx.Done():
			return
		case <-t.C:
		}
	}
}

func (e *env) scheduler() *scheduler.Scheduler {
	return scheduler.New(e.engine(), time.Minute, 100, e.log, observability.NewMetrics())
}

func (e *env) maintenance() *maintenance.Maintenance {
	return maintenance.New(maintenance.Options{
		ExecutionRetention: 24 * time.Hour, AuditRetentionDays: 365, OutboxRetention: time.Hour, WebhookDeliveryRetention: time.Hour,
		DeadLetterRetentionDays: 30, StreamRetention: time.Hour,
	}, e.db, e.rq, e.log, observability.NewMetrics())
}

// ---- seed data -----------------------------------------------------------------------------

type wf struct {
	workspaceID, workflowID, versionID uuid.UUID
	version                            int32
}

func (e *env) workspace(maxConcurrent int) uuid.UUID {
	var id uuid.UUID
	slug := "ws-" + uuid.NewString()[:8]
	if err := e.db.Pool.QueryRow(e.ctx, `INSERT INTO workspaces (name, slug, max_concurrent_executions) VALUES ($1, $2, $3) RETURNING id`, slug, slug, maxConcurrent).Scan(&id); err != nil {
		e.t.Fatal(err)
	}
	return id
}

// publish stores a workflow + immutable version. `def` may reference {{FIX}} for the fixture host.
func (e *env) publish(ws uuid.UUID, def string) wf {
	e.t.Helper()
	def = strings.ReplaceAll(def, "{{FIX}}", e.fixHost)
	var raw any
	if err := json.Unmarshal([]byte(def), &raw); err != nil {
		e.t.Fatalf("bad definition JSON: %v", err)
	}
	if res := workflow.Validate(raw, workflow.DefaultLimits); !res.Valid {
		e.t.Fatalf("test definition invalid: %+v", res.Errors)
	}
	w := wf{workspaceID: ws, version: 1}
	if err := e.db.Pool.QueryRow(e.ctx, `INSERT INTO workflows (workspace_id, name, latest_version) VALUES ($1, 'wf', 1) RETURNING id`, ws).Scan(&w.workflowID); err != nil {
		e.t.Fatal(err)
	}
	if err := e.db.Pool.QueryRow(e.ctx, `INSERT INTO workflow_versions (workspace_id, workflow_id, version, schema_version, definition, definition_hash, source_revision)
		VALUES ($1, $2, 1, 1, $3, repeat('a', 64), 1) RETURNING id`, ws, w.workflowID, def).Scan(&w.versionID); err != nil {
		e.t.Fatal(err)
	}
	return w
}

// run creates a manual execution exactly as the API does (trigger input wrapped in {"body":…}).
func (e *env) run(w wf, body any) uuid.UUID {
	e.t.Helper()
	var id uuid.UUID
	eng := e.engine()
	err := e.db.InTx(e.ctx, func(ctx context.Context, _ pgx.Tx, q *dbq.Queries) error {
		var err error
		id, err = eng.CreateExecution(ctx, q, orchestration.NewExecution{
			WorkspaceID: w.workspaceID, WorkflowID: w.workflowID, WorkflowVersionID: w.versionID, WorkflowVersion: w.version,
			TriggerType: "manual", TriggerInput: map[string]any{"body": body},
		})
		return err
	})
	if err != nil {
		e.t.Fatal(err)
	}
	return id
}

// cancel mimics the API's cancellation contract (execution-semantics.md §4).
func (e *env) cancel(id uuid.UUID) {
	e.t.Helper()
	err := e.db.InTx(e.ctx, func(ctx context.Context, tx pgx.Tx, q *dbq.Queries) error {
		var status string
		var stop *string
		var seq int64
		var ws uuid.UUID
		if err := tx.QueryRow(ctx, `SELECT status, stop_reason, event_seq, workspace_id FROM executions WHERE id=$1 FOR UPDATE`, id).Scan(&status, &stop, &seq, &ws); err != nil {
			return err
		}
		switch {
		case status == "QUEUED":
			if _, err := tx.Exec(ctx, `UPDATE executions SET status='CANCELLED', stop_reason='CANCELLED', finished_at=now(), event_seq=$2 WHERE id=$1`, id, seq+1); err != nil {
				return err
			}
			_, err := tx.Exec(ctx, `INSERT INTO execution_events (execution_id, seq, workspace_id, type, payload) VALUES ($1,$2,$3,'execution.cancelled','{}')`, id, seq+1, ws)
			return err
		case status == "RUNNING" && stop == nil:
			if _, err := tx.Exec(ctx, `UPDATE executions SET status='CANCELLING', stop_reason='CANCELLED', cancel_requested_at=now(), event_seq=$2 WHERE id=$1`, id, seq+1); err != nil {
				return err
			}
			if _, err := tx.Exec(ctx, `INSERT INTO execution_events (execution_id, seq, workspace_id, type, payload) VALUES ($1,$2,$3,'execution.cancel_requested','{}')`, id, seq+1, ws); err != nil {
				return err
			}
			_, err := tx.Exec(ctx, `INSERT INTO outbox_events (topic, execution_id, payload) VALUES ('execution.cancel', $1, $2)`, id, fmt.Sprintf(`{"v":1,"type":"execution.cancel","executionId":"%s"}`, id))
			return err
		}
		return nil
	})
	if err != nil {
		e.t.Fatal(err)
	}
}

// ---- assertions -----------------------------------------------------------------------------

func (e *env) status(id uuid.UUID) string {
	var s string
	if err := e.db.Pool.QueryRow(e.ctx, `SELECT status FROM executions WHERE id=$1`, id).Scan(&s); err != nil {
		e.t.Fatal(err)
	}
	return s
}

func (e *env) waitStatus(id uuid.UUID, timeout time.Duration, want ...string) string {
	e.t.Helper()
	deadline := time.Now().Add(timeout)
	var s string
	for time.Now().Before(deadline) {
		s = e.status(id)
		for _, w := range want {
			if s == w {
				return s
			}
		}
		time.Sleep(50 * time.Millisecond)
	}
	e.t.Fatalf("execution %s: status %s, want one of %v (nodes %v)", id, s, want, e.nodeStates(id))
	return s
}

func (e *env) waitNodeState(id uuid.UUID, nodeID string, timeout time.Duration, want ...string) {
	e.t.Helper()
	deadline := time.Now().Add(timeout)
	for time.Now().Before(deadline) {
		st := e.nodeStates(id)[nodeID]
		for _, w := range want {
			if st == w {
				return
			}
		}
		time.Sleep(25 * time.Millisecond)
	}
	e.t.Fatalf("node %s: states %v, want %v", nodeID, e.nodeStates(id), want)
}

func (e *env) nodeStates(id uuid.UUID) map[string]string {
	rows, err := e.db.Pool.Query(e.ctx, `SELECT node_id, state FROM node_executions WHERE execution_id=$1`, id)
	if err != nil {
		e.t.Fatal(err)
	}
	defer rows.Close()
	out := map[string]string{}
	for rows.Next() {
		var n, s string
		_ = rows.Scan(&n, &s)
		out[n] = s
	}
	return out
}

func (e *env) output(id uuid.UUID, nodeID string) map[string]any {
	var b []byte
	if err := e.db.Pool.QueryRow(e.ctx, `SELECT output FROM node_executions WHERE execution_id=$1 AND node_id=$2`, id, nodeID).Scan(&b); err != nil {
		e.t.Fatal(err)
	}
	var m map[string]any
	_ = json.Unmarshal(b, &m)
	return m
}

func (e *env) count(query string, args ...any) int {
	var n int
	if err := e.db.Pool.QueryRow(e.ctx, query, args...).Scan(&n); err != nil {
		e.t.Fatal(err)
	}
	return n
}

// assertEventLog checks per-execution event sequence numbers are gap-free from 1.
func (e *env) assertEventLog(id uuid.UUID) {
	e.t.Helper()
	var n, maxSeq, eventSeq int
	if err := e.db.Pool.QueryRow(e.ctx, `SELECT count(*), coalesce(max(seq),0), (SELECT event_seq FROM executions WHERE id=$1) FROM execution_events WHERE execution_id=$1`, id).Scan(&n, &maxSeq, &eventSeq); err != nil {
		e.t.Fatal(err)
	}
	if n != maxSeq || maxSeq != eventSeq {
		e.t.Fatalf("event log not gap-free: count=%d max=%d event_seq=%d", n, maxSeq, eventSeq)
	}
}

func (e *env) fixtureGet(path string) map[string]any {
	resp, err := http.Get(e.fixtures.URL + path)
	if err != nil {
		e.t.Fatal(err)
	}
	defer func() { _ = resp.Body.Close() }()
	b, _ := io.ReadAll(resp.Body)
	var m map[string]any
	_ = json.Unmarshal(b, &m)
	return m
}

// encryptCredential stores a credential encrypted exactly as the API does.
func (e *env) credential(ws uuid.UUID, typ string, payload any) uuid.UUID {
	id := uuid.Must(uuid.NewV7())
	pt, _ := json.Marshal(payload)
	block, _ := aes.NewCipher(testKey)
	gcm, _ := cipher.NewGCM(block)
	nonce := make([]byte, 12)
	_, _ = rand.Read(nonce)
	ct := gcm.Seal(nil, nonce, pt, []byte(credentials.CredentialAAD(ws.String(), id.String(), typ, 1)))
	if _, err := e.db.Pool.Exec(e.ctx, `INSERT INTO credentials (id, workspace_id, name, type, key_id, nonce, ciphertext) VALUES ($1,$2,$3,$4,'itest',$5,$6)`,
		id, ws, "cred-"+id.String()[:8], typ, nonce, ct); err != nil {
		e.t.Fatal(err)
	}
	return id
}

func claimParams(relayID string) dbq.ClaimOutboxBatchParams {
	return dbq.ClaimOutboxBatchParams{RelayID: &relayID, ClaimSeconds: 2, BatchSize: 100}
}

func planParams(id uuid.UUID, version int32) dbq.PlanScheduleParams {
	next := time.Now().Add(time.Hour)
	return dbq.PlanScheduleParams{ID: id, ConfigVersion: version, NextFireAt: &next}
}

func credStore(e *env) *execution.CredentialStore {
	return &execution.CredentialStore{DB: e.db, Keyring: keyring}
}
