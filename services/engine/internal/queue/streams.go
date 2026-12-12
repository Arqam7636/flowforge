// Package queue implements asynchronous delivery over Redis Streams consumer groups. Redis is a
// transport only: every message refers to durable PostgreSQL state, consumers are idempotent,
// and the reconciler recovers work if messages are lost (execution-semantics.md §6, §7.4).
package queue

import (
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"strconv"
	"strings"
	"time"

	"github.com/google/uuid"
	"github.com/redis/go-redis/v9"
)

// Stream, group and channel names (execution-semantics.md §6).
const (
	StreamOrchestrator = "ff:orchestrator"
	StreamTasks        = "ff:tasks"
	GroupOrchestrator  = "orchestrator"
	GroupWorkers       = "workers"
	ChannelCancel      = "ff:cancel"
	ChannelEvents      = "ff:execution-events"
	field              = "m"
)

// Message types.
const (
	TypeExecutionStart   = "execution.start"
	TypeExecutionAdvance = "execution.advance"
	TypeExecutionCancel  = "execution.cancel"
	TypeNodeDispatch     = "node.dispatch"
)

// Message is the outbox payload / stream entry body (queue-message.v1.schema.json).
type Message struct {
	V               int        `json:"v"`
	Type            string     `json:"type"`
	ExecutionID     uuid.UUID  `json:"executionId"`
	NodeExecutionID *uuid.UUID `json:"nodeExecutionId,omitempty"`
	Attempt         *int       `json:"attempt,omitempty"`
	OutboxID        string     `json:"outboxId,omitempty"`
	TraceParent     string     `json:"traceparent,omitempty"`
}

// StreamFor maps an outbox topic to its stream.
func StreamFor(topic string) (string, error) {
	switch topic {
	case TypeNodeDispatch:
		return StreamTasks, nil
	case TypeExecutionStart, TypeExecutionAdvance, TypeExecutionCancel:
		return StreamOrchestrator, nil
	}
	return "", fmt.Errorf("unknown topic %q", topic)
}

// Validator validates decoded messages against the shared JSON Schema.
type Validator func(doc any) error

// ParseMessage decodes and validates an untrusted stream payload.
func ParseMessage(raw string, validate Validator) (Message, error) {
	if len(raw) == 0 || len(raw) > 4096 {
		return Message{}, errors.New("payload empty or too large")
	}
	var doc any
	if err := json.Unmarshal([]byte(raw), &doc); err != nil {
		return Message{}, fmt.Errorf("invalid JSON: %w", err)
	}
	if err := validate(doc); err != nil {
		return Message{}, fmt.Errorf("schema: %w", err)
	}
	var m Message
	if err := json.Unmarshal([]byte(raw), &m); err != nil {
		return Message{}, err
	}
	return m, nil
}

// Delivery is one stream entry handed to a consumer.
type Delivery struct {
	ID            string
	Payload       string
	DeliveryCount int64
}

// Client wraps a go-redis client with stream operations.
type Client struct {
	R *redis.Client
}

// Connect parses REDIS_URL and pings.
func Connect(ctx context.Context, url string) (*Client, error) {
	opts, err := redis.ParseURL(url)
	if err != nil {
		return nil, fmt.Errorf("parse REDIS_URL: %w", err)
	}
	r := redis.NewClient(opts)
	pctx, cancel := context.WithTimeout(ctx, 5*time.Second)
	defer cancel()
	if err := r.Ping(pctx).Err(); err != nil {
		_ = r.Close()
		return nil, fmt.Errorf("ping redis: %w", err)
	}
	return &Client{R: r}, nil
}

// Close closes the client.
func (c *Client) Close() error { return c.R.Close() }

// EnsureGroup creates the consumer group (and stream) if needed. Starting at "0" means entries
// published before the group existed are still delivered.
func (c *Client) EnsureGroup(ctx context.Context, stream, group string) error {
	err := c.R.XGroupCreateMkStream(ctx, stream, group, "0").Err()
	if err != nil && !strings.HasPrefix(err.Error(), "BUSYGROUP") {
		return err
	}
	return nil
}

// Entry is a message to publish.
type Entry struct {
	Stream  string
	Payload string
}

// Publish appends entries with one pipeline round trip. Errors are returned per entry.
func (c *Client) Publish(ctx context.Context, entries []Entry) ([]error, error) {
	pipe := c.R.Pipeline()
	cmds := make([]*redis.StringCmd, len(entries))
	for i, e := range entries {
		cmds[i] = pipe.XAdd(ctx, &redis.XAddArgs{Stream: e.Stream, Values: map[string]any{field: e.Payload}})
	}
	_, err := pipe.Exec(ctx)
	errs := make([]error, len(entries))
	allFailed := true
	for i, cmd := range cmds {
		errs[i] = cmd.Err()
		if errs[i] == nil {
			allFailed = false
		}
	}
	if allFailed && err != nil {
		return errs, err
	}
	return errs, nil
}

// Read performs a blocking XREADGROUP for new entries.
func (c *Client) Read(ctx context.Context, stream, group, consumer string, count int64, block time.Duration) ([]Delivery, error) {
	res, err := c.R.XReadGroup(ctx, &redis.XReadGroupArgs{
		Group: group, Consumer: consumer, Streams: []string{stream, ">"}, Count: count, Block: block,
	}).Result()
	if errors.Is(err, redis.Nil) {
		return nil, nil
	}
	if err != nil {
		return nil, err
	}
	var out []Delivery
	for _, s := range res {
		for _, m := range s.Messages {
			out = append(out, Delivery{ID: m.ID, Payload: payloadOf(m), DeliveryCount: 1})
		}
	}
	return out, nil
}

func payloadOf(m redis.XMessage) string {
	if v, ok := m.Values[field].(string); ok {
		return v
	}
	return ""
}

// AutoClaim takes over entries pending longer than minIdle (abandoned by crashed consumers).
// Claiming a message never bypasses database leases: the handler still has to win the
// durable claim before doing any work.
func (c *Client) AutoClaim(ctx context.Context, stream, group, consumer string, minIdle time.Duration, count int64) ([]Delivery, error) {
	msgs, _, err := c.R.XAutoClaim(ctx, &redis.XAutoClaimArgs{
		Stream: stream, Group: group, Consumer: consumer, MinIdle: minIdle, Start: "0-0", Count: count,
	}).Result()
	if err != nil {
		if errors.Is(err, redis.Nil) {
			return nil, nil
		}
		return nil, err
	}
	out := make([]Delivery, 0, len(msgs))
	for _, m := range msgs {
		d := Delivery{ID: m.ID, Payload: payloadOf(m), DeliveryCount: 1}
		pend, perr := c.R.XPendingExt(ctx, &redis.XPendingExtArgs{Stream: stream, Group: group, Start: m.ID, End: m.ID, Count: 1}).Result()
		if perr == nil && len(pend) == 1 {
			d.DeliveryCount = pend[0].RetryCount
		}
		out = append(out, d)
	}
	return out, nil
}

// Ack acknowledges processed entries.
func (c *Client) Ack(ctx context.Context, stream, group string, ids ...string) error {
	if len(ids) == 0 {
		return nil
	}
	return c.R.XAck(ctx, stream, group, ids...).Err()
}

// Pending returns the number of delivered-but-unacknowledged entries.
func (c *Client) Pending(ctx context.Context, stream, group string) (int64, error) {
	p, err := c.R.XPending(ctx, stream, group).Result()
	if err != nil {
		return 0, err
	}
	return p.Count, nil
}

// Length returns the stream length.
func (c *Client) Length(ctx context.Context, stream string) (int64, error) {
	return c.R.XLen(ctx, stream).Result()
}

// TrimAcked removes only history that every consumer has acknowledged and that is older than
// the retention window. Entries below the group's lowest pending id (and below its
// last-delivered id) are delivered and acknowledged, so trimming them cannot lose work. MINID
// with approximation (~) only ever trims less than requested.
func (c *Client) TrimAcked(ctx context.Context, stream, group string, retention time.Duration) (int64, error) {
	threshold := fmt.Sprintf("%d-0", time.Now().Add(-retention).UnixMilli())
	groups, err := c.R.XInfoGroups(ctx, stream).Result()
	if err != nil {
		return 0, err
	}
	for _, g := range groups {
		if g.Name == group && g.LastDeliveredID != "" {
			threshold = minID(threshold, g.LastDeliveredID)
		}
	}
	pending, err := c.R.XPending(ctx, stream, group).Result()
	if err != nil {
		return 0, err
	}
	if pending.Count > 0 && pending.Lower != "" {
		threshold = minID(threshold, pending.Lower)
	}
	return c.R.XTrimMinIDApprox(ctx, stream, threshold, 0).Result()
}

func minID(a, b string) string {
	if compareIDs(a, b) <= 0 {
		return a
	}
	return b
}

func compareIDs(a, b string) int {
	am, as := splitID(a)
	bm, bs := splitID(b)
	switch {
	case am != bm:
		if am < bm {
			return -1
		}
		return 1
	case as != bs:
		if as < bs {
			return -1
		}
		return 1
	}
	return 0
}

func splitID(id string) (uint64, uint64) {
	ms, seq, _ := strings.Cut(id, "-")
	m, _ := strconv.ParseUint(ms, 10, 64)
	s, _ := strconv.ParseUint(seq, 10, 64)
	return m, s
}

// Notify publishes a best-effort pub/sub notification.
func (c *Client) Notify(ctx context.Context, channel, message string) {
	_ = c.R.Publish(ctx, channel, message).Err()
}
