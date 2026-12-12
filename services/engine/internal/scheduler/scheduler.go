// Package scheduler fires schedule triggers durably. Any number of replicas may run it:
// due schedules are claimed with FOR UPDATE SKIP LOCKED and every occurrence is recorded under
// the unique key (schedule_id, fire_at), so an occurrence starts at most one execution.
//
// Missed-run policy (after downtime longer than ENGINE_SCHEDULE_GRACE):
//   - skip:         missed occurrences are not executed; the next future occurrence is planned.
//   - catch_up_one: exactly one execution runs, for the most recent missed occurrence.
//
// Neither policy generates more than one execution per firing pass, so downtime never causes
// an unbounded burst of historical executions.
package scheduler

import (
	"context"
	"encoding/json"
	"fmt"
	"log/slog"
	"time"

	"github.com/google/uuid"
	"github.com/jackc/pgx/v5"

	"flowforge/services/engine/internal/observability"
	"flowforge/services/engine/internal/orchestration"
	"flowforge/services/engine/internal/persistence"
	"flowforge/services/engine/internal/persistence/dbq"
	"flowforge/services/engine/internal/workflow"
)

// Scheduler plans and fires schedules.
type Scheduler struct {
	engine  *orchestration.Engine
	db      *persistence.DB
	grace   time.Duration
	batch   int32
	log     *slog.Logger
	metrics *observability.Metrics
}

// New creates a scheduler.
func New(engine *orchestration.Engine, grace time.Duration, batch int32, log *slog.Logger, m *observability.Metrics) *Scheduler {
	return &Scheduler{engine: engine, db: engine.DB(), grace: grace, batch: batch, log: log.With("component", "scheduler"), metrics: m}
}

// Tick plans unplanned schedules and fires due ones. Returns the number of occurrences fired.
func (s *Scheduler) Tick(ctx context.Context) (int, error) {
	if err := s.plan(ctx); err != nil {
		return 0, err
	}
	return s.fire(ctx)
}

func (s *Scheduler) plan(ctx context.Context) error {
	q := s.db.Queries()
	rows, err := q.ListUnplannedSchedules(ctx, s.batch)
	if err != nil {
		return err
	}
	if len(rows) == 0 {
		return nil
	}
	now, err := q.DBNow(ctx)
	if err != nil {
		return err
	}
	for _, r := range rows {
		sched, err := workflow.ParseSchedule(r.CronExpression, r.Timezone)
		params := dbq.PlanScheduleParams{ID: r.ID, ConfigVersion: r.ConfigVersion}
		if err != nil {
			msg := err.Error()
			params.LastError = &msg
		} else {
			next := sched.Next(now)
			params.NextFireAt = &next
		}
		if _, err := q.PlanSchedule(ctx, params); err != nil {
			return err
		}
	}
	return nil
}

func (s *Scheduler) fire(ctx context.Context) (int, error) {
	fired := 0
	err := s.db.InTx(ctx, func(ctx context.Context, _ pgx.Tx, q *dbq.Queries) error {
		fired = 0
		due, err := q.ClaimDueSchedules(ctx, s.batch)
		if err != nil || len(due) == 0 {
			return err
		}
		now, err := q.DBNow(ctx)
		if err != nil {
			return err
		}
		for _, d := range due {
			n, err := s.fireOne(ctx, q, d, now)
			if err != nil {
				return err
			}
			fired += n
		}
		return nil
	})
	return fired, err
}

func (s *Scheduler) fireOne(ctx context.Context, q *dbq.Queries, d dbq.ClaimDueSchedulesRow, now time.Time) (int, error) {
	sched, err := workflow.ParseSchedule(d.CronExpression, d.Timezone)
	if err != nil {
		msg := err.Error()
		return 0, q.CompleteScheduleFire(ctx, dbq.CompleteScheduleFireParams{ID: d.ID, LastError: &msg})
	}
	fireAt := *d.NextFireAt
	s.metrics.SchedulerLag.Set(now.Sub(fireAt).Seconds())

	occurrence := fireAt
	outcome := "started"
	if now.Sub(fireAt) > s.grace {
		// Missed: find the most recent occurrence not after now (bounded scan).
		latest := fireAt
		for i := 0; i < 100000; i++ {
			n := sched.Next(latest)
			if n.IsZero() || n.After(now) {
				break
			}
			latest = n
		}
		occurrence = latest
		if d.MissedRunPolicy == "skip" {
			outcome = "skipped_missed"
		}
	}

	var executionID *uuid.UUID
	if outcome == "started" {
		version, err := q.GetLatestPublishedVersion(ctx, dbq.GetLatestPublishedVersionParams{ID: d.WorkflowID, WorkspaceID: d.WorkspaceID})
		if persistence.IsNoRows(err) || (err == nil && version.Status != "active") {
			outcome = "skipped_no_version"
		} else if err != nil {
			return 0, err
		}
		inserted, err := q.InsertScheduledOccurrence(ctx, dbq.InsertScheduledOccurrenceParams{ScheduleID: d.ID, FireAt: occurrence, Outcome: outcome})
		if err != nil {
			return 0, err
		}
		if inserted == 1 && outcome == "started" {
			id, err := s.engine.CreateExecution(ctx, q, orchestration.NewExecution{
				WorkspaceID: d.WorkspaceID, WorkflowID: d.WorkflowID, WorkflowVersionID: version.ID, WorkflowVersion: version.Version,
				TriggerType: "schedule", ScheduleID: &d.ID, ScheduledFor: &occurrence,
				TriggerInput: map[string]any{
					"body": map[string]any{}, "scheduledFor": occurrence.UTC().Format(time.RFC3339), "firedAt": now.UTC().Format(time.RFC3339Nano),
				},
			})
			if err != nil {
				return 0, err
			}
			executionID = &id
			if err := q.SetOccurrenceExecution(ctx, dbq.SetOccurrenceExecutionParams{ScheduleID: d.ID, FireAt: occurrence, ExecutionID: &id}); err != nil {
				return 0, err
			}
			meta, _ := json.Marshal(map[string]any{"scheduleId": d.ID, "scheduledFor": occurrence.UTC().Format(time.RFC3339), "workflowVersion": version.Version})
			target := id.String()
			if err := q.InsertAuditLog(ctx, dbq.InsertAuditLogParams{
				WorkspaceID: &d.WorkspaceID, ActorType: "schedule", Action: "execution.created",
				TargetType: ptr("execution"), TargetID: &target, Metadata: meta,
			}); err != nil {
				return 0, fmt.Errorf("audit: %w", err)
			}
		} else if inserted == 0 {
			outcome = "duplicate"
		}
	} else {
		if _, err := q.InsertScheduledOccurrence(ctx, dbq.InsertScheduledOccurrenceParams{ScheduleID: d.ID, FireAt: occurrence, Outcome: outcome}); err != nil {
			return 0, err
		}
	}

	next := sched.Next(now)
	var nextPtr *time.Time
	if !next.IsZero() {
		nextPtr = &next
	}
	if err := q.CompleteScheduleFire(ctx, dbq.CompleteScheduleFireParams{
		ID: d.ID, NextFireAt: nextPtr, LastFireAt: &occurrence, LastExecutionID: executionID,
	}); err != nil {
		return 0, err
	}
	s.metrics.ScheduleFires.WithLabelValues(outcome).Inc()
	s.log.Info("schedule fired", "schedule_id", d.ID, "workspace_id", d.WorkspaceID, "occurrence", occurrence, "outcome", outcome)
	if outcome == "started" {
		return 1, nil
	}
	return 0, nil
}

func ptr(s string) *string { return &s }
