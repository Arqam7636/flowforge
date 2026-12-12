// Command fixtures is a deterministic local HTTP service used by demos, end-to-end tests,
// resilience tests and load tests so that none of them depend on public third-party APIs.
// It is explicitly test/demo infrastructure and must not be exposed publicly.
//
// Endpoints:
//
//	GET  /healthz                         liveness
//	GET  /customers/{id}                  deterministic customer JSON
//	GET  /flaky?key=K&failures=N          first N calls per key → 503 + Retry-After: 1, then 200
//	POST /flaky/reset                     forget all flaky counters
//	ANY  /status/{code}                   respond with that status code
//	GET  /slow?ms=N                       respond after N ms (max 120000)
//	ANY  /echo                            echo method, JSON body and selected headers
//	ANY  /sequence?key=K[&ms=N]           count the call first, then wait N ms (max 120000) before replying
//	GET  /sequence/count?key=K            read a counter without incrementing
//	GET  /a /b /c                         small JSON documents for parallel demos
package main

import (
	"log/slog"
	"net/http"
	"os"
	"time"

	"flowforge/services/engine/internal/app"
	"flowforge/services/engine/internal/fixtureserver"
)

func main() {
	if len(os.Args) > 1 && os.Args[1] == "healthcheck" {
		app.Healthcheck(":8085", "/healthz")
	}
	addr := os.Getenv("HTTP_ADDR")
	if addr == "" {
		addr = ":8085"
		if p := os.Getenv("PORT"); p != "" {
			addr = ":" + p
		}
	}
	log := slog.New(slog.NewJSONHandler(os.Stdout, nil)).With("service", "flowforge-fixtures")
	srv := &http.Server{Addr: addr, Handler: fixtureserver.NewHandler(), ReadHeaderTimeout: 5 * time.Second}
	log.Info("fixtures listening", "addr", addr)
	if err := srv.ListenAndServe(); err != nil {
		log.Error("fixtures stopped", "error", err)
		os.Exit(1)
	}
}
