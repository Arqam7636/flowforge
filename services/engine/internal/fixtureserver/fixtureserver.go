// Package fixtureserver implements the deterministic fixture HTTP service (cmd/fixtures). It is
// test and demo infrastructure only.
package fixtureserver

import (
	"encoding/json"
	"fmt"
	"io"
	"net/http"
	"strconv"
	"strings"
	"sync"
	"time"
)

type counters struct {
	mu sync.Mutex
	m  map[string]int
}

func (c *counters) inc(key string) int {
	c.mu.Lock()
	defer c.mu.Unlock()
	c.m[key]++
	return c.m[key]
}

func (c *counters) get(key string) int {
	c.mu.Lock()
	defer c.mu.Unlock()
	return c.m[key]
}

func (c *counters) reset() {
	c.mu.Lock()
	defer c.mu.Unlock()
	c.m = map[string]int{}
}

func writeJSON(w http.ResponseWriter, status int, v any) {
	w.Header().Set("Content-Type", "application/json")
	w.WriteHeader(status)
	_ = json.NewEncoder(w).Encode(v)
}

// NewHandler returns the fixture routes.
func NewHandler() http.Handler {
	flaky := &counters{m: map[string]int{}}
	seq := &counters{m: map[string]int{}}
	mux := http.NewServeMux()
	mux.HandleFunc("GET /healthz", func(w http.ResponseWriter, _ *http.Request) { writeJSON(w, 200, map[string]any{"status": "ok"}) })
	mux.HandleFunc("GET /customers/{id}", func(w http.ResponseWriter, r *http.Request) {
		id := r.PathValue("id")
		n, err := strconv.Atoi(id)
		if err != nil || n <= 0 || n > 1_000_000 {
			writeJSON(w, 404, map[string]any{"error": "customer not found"})
			return
		}
		tiers := []string{"free", "pro", "enterprise"}
		writeJSON(w, 200, map[string]any{
			"id": n, "name": fmt.Sprintf("Customer %d", n), "email": fmt.Sprintf("customer%d@example.test", n),
			"tier": tiers[n%3], "lifetimeValue": float64(n%997) * 12.5, "active": n%5 != 0,
		})
	})
	mux.HandleFunc("GET /flaky", func(w http.ResponseWriter, r *http.Request) {
		key := r.URL.Query().Get("key")
		failures, _ := strconv.Atoi(r.URL.Query().Get("failures"))
		call := flaky.inc(key)
		if call <= failures {
			w.Header().Set("Retry-After", "1")
			writeJSON(w, http.StatusServiceUnavailable, map[string]any{"error": "transient failure", "call": call})
			return
		}
		writeJSON(w, 200, map[string]any{"ok": true, "call": call, "key": key})
	})
	mux.HandleFunc("POST /flaky/reset", func(w http.ResponseWriter, _ *http.Request) {
		flaky.reset()
		seq.reset()
		writeJSON(w, 200, map[string]any{"reset": true})
	})
	mux.HandleFunc("/status/{code}", func(w http.ResponseWriter, r *http.Request) {
		code, err := strconv.Atoi(r.PathValue("code"))
		if err != nil || code < 200 || code > 599 {
			code = 400
		}
		if code == 429 || code == 503 {
			w.Header().Set("Retry-After", "1")
		}
		writeJSON(w, code, map[string]any{"status": code})
	})
	mux.HandleFunc("GET /slow", func(w http.ResponseWriter, r *http.Request) {
		ms, _ := strconv.Atoi(r.URL.Query().Get("ms"))
		if ms < 0 || ms > 120000 {
			ms = 0
		}
		select {
		case <-time.After(time.Duration(ms) * time.Millisecond):
			writeJSON(w, 200, map[string]any{"sleptMs": ms})
		case <-r.Context().Done():
		}
	})
	mux.HandleFunc("/echo", func(w http.ResponseWriter, r *http.Request) {
		body, _ := io.ReadAll(io.LimitReader(r.Body, 1<<20))
		var parsed any
		_ = json.Unmarshal(body, &parsed)
		headers := map[string]string{}
		for _, h := range []string{"Content-Type", "Authorization", "Idempotency-Key", "X-Api-Key", "User-Agent"} {
			if v := r.Header.Get(h); v != "" {
				if h == "Authorization" {
					// Echo only the scheme so tests can assert credential injection without the
					// fixture ever reflecting a secret back into node output.
					v = strings.SplitN(v, " ", 2)[0] + " [present]"
				}
				if h == "X-Api-Key" {
					v = "[present]"
				}
				headers[strings.ToLower(h)] = v
			}
		}
		writeJSON(w, 200, map[string]any{"method": r.Method, "query": r.URL.Query(), "headers": headers, "body": parsed})
	})
	mux.HandleFunc("/sequence", func(w http.ResponseWriter, r *http.Request) {
		key := r.URL.Query().Get("key")
		// Count first, then optionally hold the response: a test can kill the caller mid-request
		// and still prove whether the side effect happened.
		count := seq.inc(key)
		if ms, _ := strconv.Atoi(r.URL.Query().Get("ms")); ms > 0 && ms <= 120000 {
			select {
			case <-time.After(time.Duration(ms) * time.Millisecond):
			case <-r.Context().Done():
				return
			}
		}
		writeJSON(w, 200, map[string]any{"key": key, "count": count})
	})
	mux.HandleFunc("GET /sequence/count", func(w http.ResponseWriter, r *http.Request) {
		key := r.URL.Query().Get("key")
		writeJSON(w, 200, map[string]any{"key": key, "count": seq.get(key)})
	})
	for _, name := range []string{"a", "b", "c"} {
		mux.HandleFunc("GET /"+name, func(w http.ResponseWriter, _ *http.Request) {
			writeJSON(w, 200, map[string]any{"source": name, "value": int(name[0] - 'a' + 1)})
		})
	}
	return mux
}
