// Command worker executes node attempts. Scale horizontally by running more replicas.
package main

import (
	"context"
	"fmt"
	"os"
	"os/signal"
	"syscall"
	"time"

	"github.com/google/uuid"

	"flowforge/services/engine/internal/app"
	"flowforge/services/engine/internal/config"
	"flowforge/services/engine/internal/credentials"
	"flowforge/services/engine/internal/execution"
	"flowforge/services/engine/internal/nodes"
	"flowforge/services/engine/internal/nodes/httpclient"
	"flowforge/services/engine/internal/observability"
	"flowforge/services/engine/internal/orchestration"
)

func main() {
	if len(os.Args) > 1 && os.Args[1] == "healthcheck" {
		app.Healthcheck(":9091", "/readyz")
	}
	if err := run(); err != nil {
		fmt.Fprintln(os.Stderr, "worker:", err)
		os.Exit(1)
	}
}

func run() error {
	cfg, err := config.Load("worker")
	if err != nil {
		return err
	}
	log := observability.NewLogger(cfg.LogLevel, cfg.LogFormat, cfg.ServiceName).With("instance_id", cfg.InstanceID)
	if cfg.Faults.Any() {
		log.Warn("!!! FAULT INJECTION ENABLED — never use outside resilience testing !!!", "faults", fmt.Sprintf("%+v", cfg.Faults))
	}
	keyring, err := credentials.ParseKeyring(cfg.EncryptionKeys, cfg.ActiveEncryptionKeyID)
	if err != nil {
		return fmt.Errorf("FLOWFORGE_ENCRYPTION_KEYS: %w", err)
	}
	ctx, stop := signal.NotifyContext(context.Background(), syscall.SIGINT, syscall.SIGTERM)
	defer stop()
	shutdownTracing, err := observability.SetupTracing(ctx, cfg.ServiceName, cfg.OTLPEndpoint)
	if err != nil {
		return err
	}
	db, err := app.ConnectDB(ctx, cfg, "flowforge-worker", log)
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

	client := httpclient.New(httpclient.Policy{
		AllowedHosts: cfg.HTTPAllowedHosts, AllowlistOnly: cfg.HTTPAllowlistOnly, DNSTimeout: cfg.HTTPDNSTimeout,
		ConnectTimeout: cfg.HTTPConnectTimeout, TLSTimeout: cfg.HTTPTLSTimeout, ResponseHeaderTimeout: cfg.HTTPResponseHeaderTimout,
		MaxResponseBytes: cfg.HTTPMaxResponseBytes,
	})
	email := &nodes.Email{
		Disabled: cfg.EmailDisabled,
		Default:  nodes.SMTPSettings{Host: cfg.SMTPHost, Port: cfg.SMTPPort, Username: cfg.SMTPUsername, Password: cfg.SMTPPassword, From: cfg.SMTPFrom, TLS: cfg.SMTPTLS},
		RateLimit: func(ctx context.Context, ws uuid.UUID) (int64, int64, error) {
			n, err := engine.CountRecentEmails(ctx, ws)
			return n, engine.EmailRateLimit(), err
		},
	}
	registry := nodes.NewRegistry(&nodes.HTTPRequest{Client: client}, email)
	w := execution.New(execution.Options{
		ID: cfg.InstanceID, Concurrency: cfg.WorkerConcurrency, LeaseDuration: cfg.LeaseDuration, HeartbeatInterval: cfg.HeartbeatInterval,
		ClaimIdle: cfg.ClaimIdle, MaxDeliveries: cfg.MaxDeliveries, MaxOutputBytes: cfg.MaxOutputBytes, ShutdownGrace: cfg.ShutdownGrace,
		Faults: cfg.Faults,
	}, engine, rq, registry, &execution.CredentialStore{DB: db, Keyring: keyring}, log, metrics)

	srv := observability.NewServer(cfg.HTTPAddr, metrics, []observability.Check{
		{Name: "postgres", Fn: db.Ping},
		{Name: "redis", Fn: func(ctx context.Context) error { return rq.R.Ping(ctx).Err() }},
	}, log)
	if err := srv.Start(); err != nil {
		return err
	}
	log.Info("worker started", "concurrency", cfg.WorkerConcurrency, "addr", cfg.HTTPAddr)
	if err := w.Run(ctx); err != nil {
		return err
	}
	log.Info("worker stopped")
	sctx, cancel := context.WithTimeout(context.Background(), 5*time.Second)
	defer cancel()
	_ = srv.Shutdown(sctx)
	_ = shutdownTracing(sctx)
	return nil
}
