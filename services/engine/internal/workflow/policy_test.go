package workflow

import (
	"math/rand/v2"
	"testing"
	"time"
)

func ptr[T any](v T) *T { return &v }

func TestRetryDelay(t *testing.T) {
	none := &RetryPolicy{MaxAttempts: 5, InitialDelayMs: ptr[int64](1000), MaxDelayMs: ptr[int64](5000), Jitter: "none"}
	cases := []struct {
		name string
		p    *RetryPolicy
		n    int
		ra   time.Duration
		want time.Duration
	}{
		{"first retry", none, 1, 0, time.Second},
		{"exponential", none, 2, 0, 2 * time.Second},
		{"capped", none, 5, 0, 5 * time.Second},
		{"retry-after above computed", none, 1, 3 * time.Second, 3 * time.Second},
		{"retry-after capped by max", none, 1, time.Hour, 5 * time.Second},
		{"floor", &RetryPolicy{MaxAttempts: 2, InitialDelayMs: ptr[int64](100), Jitter: "none", BackoffMultiplier: ptr(1.0)}, 1, 0, 100 * time.Millisecond},
		{"defaults", &RetryPolicy{MaxAttempts: 3, Jitter: "none"}, 2, 0, 2 * time.Second},
	}
	for _, c := range cases {
		if got := RetryDelay(c.p, c.n, c.ra, nil); got != c.want {
			t.Errorf("%s: got %v want %v", c.name, got, c.want)
		}
	}
	rnd := rand.New(rand.NewPCG(1, 2))
	for i := 0; i < 100; i++ {
		d := RetryDelay(&RetryPolicy{MaxAttempts: 3}, 3, 0, rnd)
		if d < 100*time.Millisecond || d > 4*time.Second {
			t.Fatalf("full jitter out of range: %v", d)
		}
	}
}

func TestIsIdempotent(t *testing.T) {
	cases := []struct {
		n    Node
		want bool
	}{
		{Node{Type: "log"}, true},
		{Node{Type: "email_notification"}, false},
		{Node{Type: "http_request", Config: map[string]any{"method": "GET"}}, true},
		{Node{Type: "http_request", Config: map[string]any{"method": "POST"}}, false},
		{Node{Type: "http_request", Config: map[string]any{"method": "POST", "idempotent": true}}, true},
		{Node{Type: "http_request", Config: map[string]any{"method": "PUT", "idempotent": false}}, false},
	}
	for _, c := range cases {
		if got := IsIdempotent(&c.n); got != c.want {
			t.Errorf("%+v: got %v", c.n, got)
		}
	}
}
