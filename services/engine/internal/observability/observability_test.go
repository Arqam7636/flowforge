package observability

import (
	"bytes"
	"context"
	"errors"
	"io"
	"net"
	"net/http"
	"strings"
	"testing"

	"go.opentelemetry.io/otel"
	sdktrace "go.opentelemetry.io/otel/sdk/trace"
)

func TestServerEndpoints(t *testing.T) {
	ln, _ := net.Listen("tcp", "127.0.0.1:0")
	addr := ln.Addr().String()
	_ = ln.Close()
	failing := false
	m := NewMetrics()
	m.ExecutionsFinished.WithLabelValues("SUCCEEDED").Inc()
	s := NewServer(addr, m, []Check{{Name: "db", Fn: func(context.Context) error {
		if failing {
			return errors.New("down")
		}
		return nil
	}}}, NewLogger("debug", "json", "test"))
	if err := s.Start(); err != nil {
		t.Fatal(err)
	}
	defer func() { _ = s.Shutdown(context.Background()) }()
	if err := Probe("http://" + addr + "/readyz"); err != nil {
		t.Fatalf("ready: %v", err)
	}
	failing = true
	if err := Probe("http://" + addr + "/readyz"); err == nil {
		t.Fatal("readiness should fail when a dependency is down")
	}
	if err := Probe("http://" + addr + "/livez"); err != nil {
		t.Fatalf("liveness must not depend on dependencies: %v", err)
	}
	resp, err := http.Get("http://" + addr + "/metrics")
	if err != nil {
		t.Fatal(err)
	}
	body, _ := io.ReadAll(resp.Body)
	_ = resp.Body.Close()
	if !strings.Contains(string(body), `flowforge_executions_finished_total{status="SUCCEEDED"} 1`) {
		t.Fatal("metric not exported")
	}
}

func TestLoggerAndTracePropagation(t *testing.T) {
	var buf bytes.Buffer
	newLogger(&buf, "info", "json", "svc").Info("hello", "execution_id", "x")
	if !strings.Contains(buf.String(), `"service":"svc"`) || !strings.Contains(buf.String(), `"execution_id":"x"`) {
		t.Fatalf("log %s", buf.String())
	}
	shutdown, err := SetupTracing(context.Background(), "svc", "")
	if err != nil {
		t.Fatal(err)
	}
	_ = shutdown(context.Background())
	otel.SetTracerProvider(sdktrace.NewTracerProvider())
	ctx, span := Tracer().Start(context.Background(), "producer")
	tp := TraceParent(ctx)
	span.End()
	if !strings.HasPrefix(tp, "00-") || len(LinkFrom(tp)) != 1 || LinkFrom("") != nil || LinkFrom("garbage") != nil {
		t.Fatalf("traceparent %q not round-tripped into a link", tp)
	}
}
