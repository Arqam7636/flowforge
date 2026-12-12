// Command orchestrator runs the outbox relay, the orchestrator stream consumer, timers, the
// reconciler, the scheduler and retention. Multiple replicas may run concurrently.
package main

import (
	"context"
	"fmt"
	"os"
	"os/signal"
	"syscall"
	"time"

	"flowforge/services/engine/internal/app"
	"flowforge/services/engine/internal/config"
	"flowforge/services/engine/internal/maintenance"
	"flowforge/services/engine/internal/observability"
	"flowforge/services/engine/internal/orchestration"
	"flowforge/services/engine/internal/relay"
	"flowforge/services/engine/internal/scheduler"
)

func main() {
	if len(os.Args) > 1 && os.Args[1] == "healthcheck" {
		app.Healthcheck(":9090", "/readyz")
	}
	if err := run(); err != nil {
		fmt.Fprintln(os.Stderr, "orchestrator:", err)
		os.Exit(1)
	}
}

func run() error {
	cfg, err := config.Load("orchestrator")
	if err != nil {
		return err
	}
	log := observability.NewLogger(cfg.LogLevel, cfg.LogFormat, cfg.ServiceName).With("instance_id", cfg.InstanceID)
	if cfg.Faults.Any() {
		log.Warn("!!! FAULT INJECTION ENABLED — never use outside resilience testing !!!", "faults", fmt.Sprintf("%+v", cfg.Faults))
	}
	ctx, stop := signal.NotifyContext(context.Background(), syscall.SIGINT, syscall.SIGTERM)
	defer stop()

	shutdownTracing, err := observability.SetupTracing(ctx, cfg.ServiceName, cfg.OTLPEndpoint)
	if err != nil {
		return err
	}
	db, err := app.ConnectDB(ctx, cfg, "flowforge-orchestrator", log)
	if err != nil {
		return err
	}
	defer db.Close()
	rq, err := app.ConnectRedis(ctx, cfg, log)
	if err != nil {
		return err
	}
	defer func() { _ = rq.Close() }()

	metrics := observability.NewMetrics()
	metrics.RegisterPool(db.Pool)
	engine := orchestration.New(db, rq, app.EngineConfig(cfg), log, metrics)
	srv := observability.NewServer(cfg.HTTPAddr, metrics, []observability.Check{
		{Name: "postgres", Fn: db.Ping},
		{Name: "redis", Fn: func(ctx context.Context) error { return rq.R.Ping(ctx).Err() }},
	}, log)
	if err := srv.Start(); err != nil {
		return err
	}

	rel := relay.New(relay.Options{
		ID: cfg.InstanceID, DatabaseURL: cfg.DatabaseURL, BatchSize: cfg.OutboxBatchSize, ClaimTimeout: cfg.OutboxClaimTimeout,
		PollInterval: cfg.OutboxPollInterval, CrashAfterPublishForTest: cfg.Faults.RelayCrashAfterPublishBeforeMark,
	}, db, rq, log, metrics)
	sched := scheduler.New(engine, cfg.ScheduleGrace, 100, log, metrics)
	maint := maintenance.New(maintenance.Options{
		ExecutionRetention: cfg.Retention, AuditRetentionDays: cfg.AuditRetentionDays, OutboxRetention: cfg.OutboxPublishedRetention,
		WebhookDeliveryRetention: cfg.WebhookDeliveryRetention, DeadLetterRetentionDays: cfg.DeadLetterRetentionInDays,
		StreamRetention: cfg.StreamRetention,
	}, db, rq, log, metrics)

	var g app.Group
	g.Go(func() { _ = rel.Run(ctx) })
	g.Go(func() {
		if err := engine.RunConsumer(ctx, rq, orchestration.ConsumerOptions{
			ID: cfg.InstanceID, Concurrency: cfg.OrchestratorConcurrency, ClaimIdle: cfg.ClaimIdle, MaxDeliveries: cfg.MaxDeliveries,
		}); err != nil {
			log.Error("consumer stopped", "error", err)
			stop()
		}
	})
	g.Go(func() {
		app.Every(ctx, cfg.TimerInterval, "timers", log, func(ctx context.Context) error { _, err := engine.RunTimers(ctx); return err })
	})
	g.Go(func() { app.Every(ctx, cfg.ReconcileInterval, "reconcile", log, engine.Reconcile) })
	g.Go(func() {
		app.Every(ctx, cfg.SchedulerInterval, "scheduler", log, func(ctx context.Context) error { _, err := sched.Tick(ctx); return err })
	})
	g.Go(func() {
		app.Every(ctx, cfg.RetentionInterval, "retention", log, func(ctx context.Context) error {
			totals, err := maint.RunRetention(ctx)
			for table, n := range totals {
				if n > 0 {
					log.Info("retention removed rows", "table", table, "rows", n)
				}
			}
			return err
		})
	})
	g.Go(func() {
		app.Every(ctx, cfg.StatsInterval, "stats", log, func(ctx context.Context) error { maint.RefreshStats(ctx); return nil })
	})
	log.Info("orchestrator started", "addr", cfg.HTTPAddr)

	<-ctx.Done()
	log.Info("shutting down")
	if !g.Wait(cfg.ShutdownGrace) {
		log.Warn("shutdown grace elapsed with work still running")
	}
	sctx, cancel := context.WithTimeout(context.Background(), 5*time.Second)
	defer cancel()
	_ = srv.Shutdown(sctx)
	_ = shutdownTracing(sctx)
	return nil
}
