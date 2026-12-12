// Package app holds wiring shared by the engine binaries.
package app

import (
	"context"
	"fmt"
	"log/slog"
	"os"
	"strings"
	"sync"
	"time"

	"flowforge/services/engine/internal/config"
	"flowforge/services/engine/internal/observability"
	"flowforge/services/engine/internal/orchestration"
	"flowforge/services/engine/internal/persistence"
	"flowforge/services/engine/internal/queue"
	"flowforge/services/engine/internal/workflow"
)

// Healthcheck implements the `<binary> healthcheck` subcommand used by container health checks
// in images without curl/wget. It probes the local readiness endpoint.
func Healthcheck(defaultAddr, path string) {
	addr := os.Getenv("HTTP_ADDR")
	if addr == "" {
		addr = defaultAddr
	}
	if strings.HasPrefix(addr, ":") {
		addr = "127.0.0.1" + addr
	}
	if err := observability.Probe("http://" + addr + path); err != nil {
		fmt.Fprintln(os.Stderr, "unhealthy:", err)
		os.Exit(1)
	}
	os.Exit(0)
}

// ConnectDB retries until the database is reachable or the timeout passes.
func ConnectDB(ctx context.Context, cfg *config.Config, name string, log *slog.Logger) (*persistence.DB, error) {
	var lastErr error
	deadline := time.Now().Add(60 * time.Second)
	for time.Now().Before(deadline) && ctx.Err() == nil {
		db, err := persistence.Open(ctx, cfg.DatabaseURL, cfg.DatabaseMaxConns, name)
		if err == nil {
			return db, nil
		}
		lastErr = err
		log.Warn("database not reachable yet", "error", err)
		time.Sleep(2 * time.Second)
	}
	return nil, fmt.Errorf("database unavailable: %w", lastErr)
}

// ConnectRedis retries until Redis is reachable or the timeout passes.
func ConnectRedis(ctx context.Context, cfg *config.Config, log *slog.Logger) (*queue.Client, error) {
	var lastErr error
	deadline := time.Now().Add(60 * time.Second)
	for time.Now().Before(deadline) && ctx.Err() == nil {
		c, err := queue.Connect(ctx, cfg.RedisURL)
		if err == nil {
			return c, nil
		}
		lastErr = err
		log.Warn("redis not reachable yet", "error", err)
		time.Sleep(2 * time.Second)
	}
	return nil, fmt.Errorf("redis unavailable: %w", lastErr)
}

// EngineConfig maps configuration to orchestration settings.
func EngineConfig(cfg *config.Config) orchestration.Config {
	ec := orchestration.Config{
		MaxParallelNodes:         cfg.MaxParallelNodes,
		GlobalMaxRunning:         cfg.GlobalMaxRunning,
		WorkspaceMaxRunningNodes: cfg.WorkspaceMaxRunningNodes,
		MaxQueueWait:             cfg.MaxQueueWait,
		RedispatchAfter:          cfg.RedispatchAfter,
		StallAfter:               cfg.StallAfter,
		Limits:                   workflow.Limits{MaxNodes: cfg.WorkflowMaxNodes, MaxEdges: cfg.WorkflowMaxEdges},
		BatchSize:                100,
		EmailRatePerHour:         cfg.EmailRatePerHour,
	}
	if cfg.IsDemo() {
		ec.MaxDelay = cfg.DemoMaxDelay
	}
	return ec
}

// Group runs goroutines and waits for them.
type Group struct{ wg sync.WaitGroup }

// Go starts fn.
func (g *Group) Go(fn func()) {
	g.wg.Add(1)
	go func() { defer g.wg.Done(); fn() }()
}

// Wait waits up to timeout; it returns false if goroutines are still running.
func (g *Group) Wait(timeout time.Duration) bool {
	done := make(chan struct{})
	go func() { g.wg.Wait(); close(done) }()
	select {
	case <-done:
		return true
	case <-time.After(timeout):
		return false
	}
}

// Every runs fn at the interval until ctx is cancelled; panics and errors are logged, never fatal.
func Every(ctx context.Context, interval time.Duration, name string, log *slog.Logger, fn func(context.Context) error) {
	t := time.NewTicker(interval)
	defer t.Stop()
	for {
		func() {
			defer func() {
				if r := recover(); r != nil {
					log.Error("periodic task panicked", "task", name, "panic", fmt.Sprint(r))
				}
			}()
			if err := fn(ctx); err != nil && ctx.Err() == nil {
				log.Error("periodic task failed", "task", name, "error", err)
			}
		}()
		select {
		case <-ctx.Done():
			return
		case <-t.C:
		}
	}
}
