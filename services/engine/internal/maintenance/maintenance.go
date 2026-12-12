// Package maintenance runs retention cleanup and refreshes operational gauges.
//
// Retention deletes in bounded batches (each statement touches at most BatchSize rows and runs
// in its own short transaction) and never deletes non-terminal execution state
// (docs/architecture/data-model.md "Retention and deletion").
package maintenance

import (
	"context"
	"log/slog"
	"time"

	"flowforge/services/engine/internal/observability"
	"flowforge/services/engine/internal/persistence"
	"flowforge/services/engine/internal/persistence/dbq"
	"flowforge/services/engine/internal/queue"
)

// Options configure retention.
type Options struct {
	ExecutionRetention       time.Duration
	AuditRetentionDays       int32
	OutboxRetention          time.Duration
	WebhookDeliveryRetention time.Duration
	DeadLetterRetentionDays  int32
	AuthRetentionDays        int32
	StreamRetention          time.Duration
	BatchSize                int32
}

// Maintenance runs periodic housekeeping.
type Maintenance struct {
	opts    Options
	db      *persistence.DB
	q       *queue.Client
	log     *slog.Logger
	metrics *observability.Metrics
}

// New creates a Maintenance.
func New(opts Options, db *persistence.DB, q *queue.Client, log *slog.Logger, m *observability.Metrics) *Maintenance {
	if opts.BatchSize == 0 {
		opts.BatchSize = 1000
	}
	if opts.AuthRetentionDays == 0 {
		opts.AuthRetentionDays = 30
	}
	return &Maintenance{opts: opts, db: db, q: q, log: log.With("component", "maintenance"), metrics: m}
}

// RunRetention deletes expired data in batches and returns total rows removed per table.
func (m *Maintenance) RunRetention(ctx context.Context) (map[string]int64, error) {
	q := m.db.Queries()
	b := m.opts.BatchSize
	jobs := []struct {
		table string
		fn    func() (int64, error)
	}{
		{"executions", func() (int64, error) {
			return q.DeleteExpiredExecutions(ctx, dbq.DeleteExpiredExecutionsParams{AgeSeconds: m.opts.ExecutionRetention.Seconds(), BatchSize: b})
		}},
		{"scheduled_occurrences", func() (int64, error) {
			return q.DeleteOldScheduledOccurrences(ctx, dbq.DeleteOldScheduledOccurrencesParams{AgeSeconds: m.opts.ExecutionRetention.Seconds(), BatchSize: b})
		}},
		{"outbox_events", func() (int64, error) {
			return q.DeletePublishedOutbox(ctx, dbq.DeletePublishedOutboxParams{AgeSeconds: m.opts.OutboxRetention.Seconds(), BatchSize: b})
		}},
		{"webhook_deliveries", func() (int64, error) {
			return q.DeleteExpiredWebhookDeliveries(ctx, dbq.DeleteExpiredWebhookDeliveriesParams{AgeSeconds: m.opts.WebhookDeliveryRetention.Seconds(), BatchSize: b})
		}},
		{"idempotency_records", func() (int64, error) { return q.DeleteExpiredIdempotencyRecords(ctx, b) }},
		{"sessions", func() (int64, error) {
			return q.DeleteExpiredSessions(ctx, dbq.DeleteExpiredSessionsParams{RetentionDays: m.opts.AuthRetentionDays, BatchSize: b})
		}},
		{"password_reset_tokens", func() (int64, error) {
			return q.DeleteExpiredPasswordResetTokens(ctx, dbq.DeleteExpiredPasswordResetTokensParams{RetentionDays: m.opts.AuthRetentionDays, BatchSize: b})
		}},
		{"workspace_invitations", func() (int64, error) {
			return q.DeleteFinishedInvitations(ctx, dbq.DeleteFinishedInvitationsParams{RetentionDays: m.opts.AuthRetentionDays, BatchSize: b})
		}},
		{"queue_dead_letters", func() (int64, error) {
			return q.DeleteOldDeadLetters(ctx, dbq.DeleteOldDeadLettersParams{RetentionDays: m.opts.DeadLetterRetentionDays, BatchSize: b})
		}},
		{"audit_logs", func() (int64, error) {
			return q.DeleteExpiredAuditLogs(ctx, dbq.DeleteExpiredAuditLogsParams{RetentionDays: m.opts.AuditRetentionDays, BatchSize: b})
		}},
	}
	totals := map[string]int64{}
	for _, j := range jobs {
		for i := 0; i < 1000 && ctx.Err() == nil; i++ { // bounded loop per run
			n, err := j.fn()
			if err != nil {
				return totals, err
			}
			totals[j.table] += n
			if n < int64(b) {
				break
			}
		}
		if totals[j.table] > 0 {
			m.metrics.RetentionDeleted.WithLabelValues(j.table).Add(float64(totals[j.table]))
		}
	}
	return totals, nil
}

// RefreshStats updates gauges from durable state and Redis, and trims acknowledged stream
// history.
func (m *Maintenance) RefreshStats(ctx context.Context) {
	q := m.db.Queries()
	if rows, err := q.ExecutionStatusCounts(ctx); err == nil {
		for _, s := range []string{"QUEUED", "RUNNING", "CANCELLING"} {
			m.metrics.ExecutionsByStatus.WithLabelValues(s).Set(0)
		}
		for _, r := range rows {
			m.metrics.ExecutionsByStatus.WithLabelValues(r.Status).Set(float64(r.Count))
		}
	}
	if r, err := q.OldestReadyNodeAge(ctx); err == nil {
		m.metrics.OldestReadyTaskAge.Set(r.AgeSeconds)
		m.metrics.ReadyTasks.Set(float64(r.ReadyCount))
	}
	if r, err := q.OutboxStats(ctx); err == nil {
		m.metrics.OutboxBacklog.Set(float64(r.Backlog))
		m.metrics.OutboxOldestAge.Set(r.OldestAgeSeconds)
	}
	if lag, err := q.SchedulerLag(ctx); err == nil {
		m.metrics.SchedulerLag.Set(lag)
	}
	for stream, group := range map[string]string{queue.StreamTasks: queue.GroupWorkers, queue.StreamOrchestrator: queue.GroupOrchestrator} {
		if n, err := m.q.Length(ctx, stream); err == nil {
			m.metrics.QueueLength.WithLabelValues(stream).Set(float64(n))
		}
		if n, err := m.q.Pending(ctx, stream, group); err == nil {
			m.metrics.QueuePending.WithLabelValues(stream).Set(float64(n))
		}
		if _, err := m.q.TrimAcked(ctx, stream, group, m.opts.StreamRetention); err != nil {
			m.log.Debug("stream trim skipped", "stream", stream, "error", err)
		}
	}
}
