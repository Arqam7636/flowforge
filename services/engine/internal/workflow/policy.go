package workflow

import (
	"math"
	"math/rand/v2"
	"time"
)

const minRetryDelay = 100 * time.Millisecond

// RetryDelay computes the delay before retry number n (n=1 is the first retry, i.e. the second
// attempt): min(maxDelay, initial × multiplier^(n−1)), then full jitter when enabled (default),
// floored at 100 ms. A server-provided Retry-After is honoured up to maxDelay.
func RetryDelay(p *RetryPolicy, n int, retryAfter time.Duration, rnd *rand.Rand) time.Duration {
	initial := float64(DefaultInitialDelayMs)
	maxDelay := float64(DefaultMaxDelayMs)
	mult := DefaultBackoffMultiplier
	jitter := "full"
	if p != nil {
		if p.InitialDelayMs != nil {
			initial = float64(*p.InitialDelayMs)
		}
		if p.MaxDelayMs != nil {
			maxDelay = float64(*p.MaxDelayMs)
		}
		if p.BackoffMultiplier != nil {
			mult = *p.BackoffMultiplier
		}
		if p.Jitter != "" {
			jitter = p.Jitter
		}
	}
	if n < 1 {
		n = 1
	}
	d := math.Min(maxDelay, initial*math.Pow(mult, float64(n-1)))
	if jitter == "full" {
		if rnd != nil {
			d = rnd.Float64() * d
		} else {
			d = rand.Float64() * d //nolint:gosec // jitter does not need cryptographic randomness
		}
	}
	delay := time.Duration(d) * time.Millisecond
	if retryAfter > 0 {
		ra := retryAfter
		if limit := time.Duration(maxDelay) * time.Millisecond; ra > limit {
			ra = limit
		}
		if ra > delay {
			delay = ra
		}
	}
	if delay < minRetryDelay {
		delay = minRetryDelay
	}
	return delay
}

// IsIdempotent reports whether repeating the node's operation after an ambiguous interruption
// (worker crash, lost lease, timeout after sending) is safe. Pure nodes are idempotent; email
// is never idempotent; HTTP follows `idempotent` or defaults by method.
func IsIdempotent(n *Node) bool {
	switch n.Type {
	case "email_notification":
		return false
	case "http_request":
		if v, ok := n.Config["idempotent"].(bool); ok {
			return v
		}
		switch n.Config["method"] {
		case "POST", "PATCH":
			return false
		}
		return true
	}
	return true
}
