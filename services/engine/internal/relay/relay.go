// Package relay publishes transactional-outbox rows to Redis Streams (ADR-0004).
//
// Claims use a short single-statement transaction with FOR UPDATE SKIP LOCKED, publication
// happens outside any transaction, and rows are marked published afterwards. A crash between
// XADD and marking leaves the claim to expire, so the row is published again: duplicates are
// expected and every consumer is idempotent.
package relay

import (
	"context"
	"encoding/json"
	"fmt"
	"log/slog"
	"math"
	"os"
	"strconv"
	"time"

	"github.com/jackc/pgx/v5"

	"flowforge/services/engine/internal/observability"
	"flowforge/services/engine/internal/persistence"
	"flowforge/services/engine/internal/persistence/dbq"
	"flowforge/services/engine/internal/queue"
)

// Options configure the relay.
type Options struct {
	ID                       string
	DatabaseURL              string
	BatchSize                int32
	ClaimTimeout             time.Duration
	PollInterval             time.Duration
	CrashAfterPublishForTest bool
}

// Relay moves outbox rows to streams.
type Relay struct {
	opts    Options
	db      *persistence.DB
	q       *queue.Client
	log     *slog.Logger
	metrics *observability.Metrics
}

// New creates a relay.
func New(opts Options, db *persistence.DB, q *queue.Client, log *slog.Logger, m *observability.Metrics) *Relay {
	return &Relay{opts: opts, db: db, q: q, log: log.With("component", "outbox-relay"), metrics: m}
}

// Run publishes until ctx is cancelled.
func (r *Relay) Run(ctx context.Context) error {
	wake := make(chan struct{}, 1)
	if r.opts.DatabaseURL != "" {
		go r.listen(ctx, wake)
	}
	failures := 0
	timer := time.NewTimer(0)
	defer timer.Stop()
	for {
		select {
		case <-ctx.Done():
			return nil
		case <-wake:
		case <-timer.C:
		}
		n, err := r.PublishBatch(ctx)
		next := r.opts.PollInterval
		switch {
		case err != nil && ctx.Err() == nil:
			failures++
			next = time.Duration(math.Min(float64(5*time.Second), float64(100*time.Millisecond)*math.Pow(2, float64(failures))))
			r.log.Warn("outbox publish failed", "error", err, "retry_in", next)
		case n >= int(r.opts.BatchSize):
			failures = 0
			next = 0 // more rows are probably waiting
		default:
			failures = 0
		}
		if !timer.Stop() {
			select {
			case <-timer.C:
			default:
			}
		}
		timer.Reset(next)
	}
}

// listen converts NOTIFY flowforge_outbox into wake-ups; polling remains the fallback.
func (r *Relay) listen(ctx context.Context, wake chan<- struct{}) {
	for ctx.Err() == nil {
		conn, err := pgx.Connect(ctx, r.opts.DatabaseURL)
		if err == nil {
			_, err = conn.Exec(ctx, "LISTEN flowforge_outbox")
		}
		for err == nil {
			_, err = conn.WaitForNotification(ctx)
			if err == nil {
				select {
				case wake <- struct{}{}:
				default:
				}
			}
		}
		if conn != nil {
			_ = conn.Close(context.WithoutCancel(ctx))
		}
		if ctx.Err() == nil {
			r.log.Debug("outbox listener reconnecting", "error", err)
			time.Sleep(time.Second)
		}
	}
}

// PublishBatch claims, publishes and marks one batch; it returns the number of rows claimed.
func (r *Relay) PublishBatch(ctx context.Context) (int, error) {
	q := r.db.Queries()
	rows, err := q.ClaimOutboxBatch(ctx, dbq.ClaimOutboxBatchParams{
		RelayID: &r.opts.ID, ClaimSeconds: r.opts.ClaimTimeout.Seconds(), BatchSize: r.opts.BatchSize,
	})
	if err != nil {
		return 0, fmt.Errorf("claim outbox: %w", err)
	}
	if len(rows) == 0 {
		return 0, nil
	}
	ctx, span := observability.Tracer().Start(ctx, "outbox.publish")
	defer span.End()

	entries := make([]queue.Entry, 0, len(rows))
	ids := make([]int64, 0, len(rows))
	var invalid []int64
	for _, row := range rows {
		stream, err := queue.StreamFor(row.Topic)
		var body map[string]any
		if err == nil {
			err = json.Unmarshal(row.Payload, &body)
		}
		if err != nil {
			invalid = append(invalid, row.ID)
			continue
		}
		body["outboxId"] = strconv.FormatInt(row.ID, 10)
		payload, _ := json.Marshal(body)
		entries = append(entries, queue.Entry{Stream: stream, Payload: string(payload)})
		ids = append(ids, row.ID)
	}
	var published, failed []int64
	if len(entries) > 0 {
		errs, err := r.q.Publish(ctx, entries)
		if err != nil {
			failed = ids
		} else {
			for i, e := range errs {
				if e == nil {
					published = append(published, ids[i])
				} else {
					failed = append(failed, ids[i])
				}
			}
		}
	}
	if r.opts.CrashAfterPublishForTest && len(published) > 0 {
		r.log.Error("FAULT INJECTION: exiting after XADD, before marking outbox rows published")
		os.Exit(3)
	}
	wctx := context.WithoutCancel(ctx)
	if len(published) > 0 {
		if err := q.MarkOutboxPublished(wctx, dbq.MarkOutboxPublishedParams{Ids: published, RelayID: &r.opts.ID}); err != nil {
			// The claim will expire and the rows will be republished (duplicates are harmless).
			return len(rows), fmt.Errorf("mark published: %w", err)
		}
		r.metrics.OutboxPublished.Add(float64(len(published)))
	}
	if len(failed) > 0 {
		r.metrics.OutboxPublishFailures.Add(float64(len(failed)))
		_ = q.MarkOutboxFailed(wctx, dbq.MarkOutboxFailedParams{Ids: failed, RelayID: &r.opts.ID, LastError: ptr("redis publish failed"), BackoffSeconds: 1})
	}
	if len(invalid) > 0 {
		// Malformed rows are a programming error; park them far in the future for inspection.
		_ = q.MarkOutboxFailed(wctx, dbq.MarkOutboxFailedParams{Ids: invalid, RelayID: &r.opts.ID, LastError: ptr("invalid topic or payload"), BackoffSeconds: 86400})
		r.log.Error("invalid outbox rows parked", "ids", invalid)
	}
	return len(rows), nil
}

func ptr(s string) *string { return &s }
