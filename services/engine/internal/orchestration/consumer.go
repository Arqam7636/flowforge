package orchestration

import (
	"context"
	"sync"
	"time"

	"go.opentelemetry.io/otel/attribute"

	"flowforge/services/engine/internal/observability"
	"flowforge/services/engine/internal/queue"
	"flowforge/services/engine/internal/workflow"
)

// ConsumerOptions configure the orchestrator stream consumer.
type ConsumerOptions struct {
	ID            string
	Concurrency   int
	ClaimIdle     time.Duration
	MaxDeliveries int64
	BlockTimeout  time.Duration
}

// RunConsumer handles ff:orchestrator messages with bounded concurrency until ctx ends.
// Messages are acknowledged only after their effect is committed (or proven obsolete).
func (e *Engine) RunConsumer(ctx context.Context, q *queue.Client, opts ConsumerOptions) error {
	if err := q.EnsureGroup(ctx, queue.StreamOrchestrator, queue.GroupOrchestrator); err != nil {
		return err
	}
	if opts.BlockTimeout == 0 {
		opts.BlockTimeout = 2 * time.Second
	}
	sem := make(chan struct{}, opts.Concurrency)
	var wg sync.WaitGroup
	lastClaim := time.Time{}
	for ctx.Err() == nil {
		var ds []queue.Delivery
		var err error
		if time.Since(lastClaim) > opts.ClaimIdle/2 {
			lastClaim = time.Now()
			ds, err = q.AutoClaim(ctx, queue.StreamOrchestrator, queue.GroupOrchestrator, opts.ID, opts.ClaimIdle, int64(opts.Concurrency))
		}
		if len(ds) == 0 && err == nil {
			ds, err = q.Read(ctx, queue.StreamOrchestrator, queue.GroupOrchestrator, opts.ID, int64(opts.Concurrency), opts.BlockTimeout)
		}
		if err != nil {
			if ctx.Err() == nil {
				e.log.Warn("orchestrator stream read failed", "error", err)
				time.Sleep(time.Second)
			}
			continue
		}
		for _, d := range ds {
			sem <- struct{}{}
			wg.Add(1)
			go func(d queue.Delivery) {
				defer wg.Done()
				defer func() { <-sem }()
				e.handleDelivery(context.WithoutCancel(ctx), q, d, opts.MaxDeliveries)
			}(d)
		}
	}
	wg.Wait()
	return nil
}

func (e *Engine) handleDelivery(ctx context.Context, q *queue.Client, d queue.Delivery, maxDeliveries int64) {
	ack := func() {
		if err := q.Ack(ctx, queue.StreamOrchestrator, queue.GroupOrchestrator, d.ID); err != nil {
			e.log.Warn("ack failed", "message_id", d.ID, "error", err)
		}
	}
	m, err := queue.ParseMessage(d.Payload, workflow.ValidateQueueMessage)
	if err != nil || m.Type == queue.TypeNodeDispatch {
		e.metrics.DeadLetters.WithLabelValues(queue.StreamOrchestrator, "invalid-message").Inc()
		_ = e.DeadLetter(ctx, queue.StreamOrchestrator, queue.GroupOrchestrator, d, "invalid-message")
		ack()
		return
	}
	if d.DeliveryCount > maxDeliveries {
		e.metrics.DeadLetters.WithLabelValues(queue.StreamOrchestrator, "delivery-budget-exceeded").Inc()
		_ = e.DeadLetter(ctx, queue.StreamOrchestrator, queue.GroupOrchestrator, d, "delivery-budget-exceeded")
		ack()
		return
	}
	ctx, span := observability.Tracer().Start(ctx, "orchestrator."+m.Type, observability.LinkFrom(m.TraceParent)...)
	span.SetAttributes(attribute.String("flowforge.execution_id", m.ExecutionID.String()))
	defer span.End()
	if err := e.HandleMessage(ctx, m); err != nil {
		e.metrics.MessagesHandled.WithLabelValues(m.Type, "error").Inc()
		e.log.Error("message handling failed; left pending for redelivery", "type", m.Type, "execution_id", m.ExecutionID, "error", err)
		return
	}
	e.metrics.MessagesHandled.WithLabelValues(m.Type, "ok").Inc()
	ack()
}
