package nodes

import (
	"context"
	"errors"
	"io"
	"log/slog"
	"net/http"
	"net/http/httptest"
	"net/netip"
	"net/url"
	"strings"
	"testing"
	"time"

	"github.com/google/uuid"

	"flowforge/services/engine/internal/expr"
	"flowforge/services/engine/internal/nodes/httpclient"
	"flowforge/services/engine/internal/workflow"
)

var discard = slog.New(slog.NewTextHandler(io.Discard, nil))

func req(n workflow.Node, scope *expr.Scope) *Request {
	if scope == nil {
		scope = &expr.Scope{Trigger: map[string]any{"body": map[string]any{"x": 1.0}}}
	}
	return &Request{Node: &n, Scope: scope, MaxOutputBytes: 1 << 16, Log: discard, NodeExecutionID: uuid.New(), WorkspaceID: uuid.New()}
}

func asFailure(t *testing.T, err error) *Failure {
	t.Helper()
	var f *Failure
	if !errors.As(err, &f) {
		t.Fatalf("expected *Failure, got %v", err)
	}
	return f
}

func TestPureNodes(t *testing.T) {
	r, err := Condition(context.Background(), req(workflow.Node{Type: "condition", Config: map[string]any{"condition": map[string]any{"left": "{{ $trigger.body.x }}", "op": "eq", "right": 1.0}}}, nil))
	if err != nil || r.Output.(map[string]any)["result"] != true {
		t.Fatalf("condition %v %v", r, err)
	}
	_, err = Condition(context.Background(), req(workflow.Node{Type: "condition", Config: map[string]any{"condition": map[string]any{"left": "{{ $trigger.body.nope }}", "op": "eq", "right": 1.0}}}, nil))
	if f := asFailure(t, err); f.Class != Permanent || f.Code != "missing-value" {
		t.Fatalf("got %+v", f)
	}
	r, err = Transform(context.Background(), req(workflow.Node{Type: "transform", Config: map[string]any{"output": map[string]any{"y": "{{ $trigger.body.x }}"}}}, nil))
	if err != nil || r.Output.(map[string]any)["y"] != 1.0 {
		t.Fatalf("transform %v %v", r, err)
	}
	big := req(workflow.Node{Type: "transform", Config: map[string]any{"output": strings.Repeat("x", 100)}}, nil)
	big.MaxOutputBytes = 10
	if _, err := Transform(context.Background(), big); asFailure(t, err).Code != "expression-result-too-large" {
		t.Fatalf("size limit not enforced")
	}
	m := req(workflow.Node{Type: "merge"}, nil)
	m.Inputs = []Input{{NodeID: "z", State: "SUCCEEDED", Output: 1.0}, {NodeID: "a", State: "SKIPPED"}, {NodeID: "b", State: "SUCCEEDED", Output: 2.0}}
	r, _ = Merge(context.Background(), m)
	out := r.Output.(map[string]any)
	br := out["branches"].([]any)
	if br[0].(map[string]any)["node"] != "b" || br[1].(map[string]any)["node"] != "z" || out["skipped"].([]any)[0] != "a" {
		t.Fatalf("merge %v", out)
	}
}

func TestLogRedactionAndBounds(t *testing.T) {
	n := workflow.Node{Type: "log", Config: map[string]any{
		"message": "auth Bearer abcdefghijklmnop " + strings.Repeat("é", 3000),
		"fields":  map[string]any{"password": "p", "nested": map[string]any{"apiKey": "k", "ok": "v"}, "list": []any{map[string]any{"Authorization": "x"}}},
	}}
	r, err := Log(context.Background(), req(n, nil))
	if err != nil {
		t.Fatal(err)
	}
	out := r.Output.(map[string]any)
	msg := out["message"].(string)
	if strings.Contains(msg, "abcdefghijklmnop") || len(msg) > 2100 {
		t.Fatalf("message not redacted/bounded (len %d)", len(msg))
	}
	f := out["fields"].(map[string]any)
	if f["password"] != "[REDACTED]" || f["nested"].(map[string]any)["apiKey"] != "[REDACTED]" || f["nested"].(map[string]any)["ok"] != "v" {
		t.Fatalf("fields %v", f)
	}
	if r.LogEvent == nil || out["level"] != "info" {
		t.Fatal("log event missing")
	}
}

type stubCreds map[string]*Credential

func (s stubCreds) Resolve(_ context.Context, _, id uuid.UUID) (*Credential, error) {
	if c, ok := s[id.String()]; ok {
		return c, nil
	}
	return nil, errors.New("missing")
}

type resolver struct{}

func (resolver) LookupNetIP(context.Context, string, string) ([]netip.Addr, error) {
	return []netip.Addr{netip.MustParseAddr("127.0.0.1")}, nil
}

func httpNode(t *testing.T, srv *httptest.Server, cfg map[string]any) (*HTTPRequest, *Request) {
	u, _ := url.Parse(srv.URL)
	cfg["url"] = strings.Replace(cfg["url"].(string), "HOST", "fixtures:"+u.Port(), 1)
	h := &HTTPRequest{Client: httpclient.New(httpclient.Policy{Resolver: resolver{}, AllowedHosts: []string{"fixtures"}})}
	r := req(workflow.Node{Type: "http_request", Config: cfg}, nil)
	return h, r
}

func TestHTTPRequestClassification(t *testing.T) {
	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		switch r.URL.Path {
		case "/ok":
			w.Header().Set("Content-Type", "application/json")
			w.Header().Set("Set-Cookie", "secret=1")
			_, _ = w.Write([]byte(`{"auth":"` + r.Header.Get("Authorization") + `","key":"` + r.Header.Get("X-Key") + r.URL.Query().Get("k") + `","q":"` + r.URL.Query().Get("a") + `"}`))
		case "/text":
			_, _ = w.Write([]byte("plain"))
		case "/slow":
			time.Sleep(2 * time.Second)
		default:
			code := map[string]int{"/429": 429, "/500": 500, "/404": 404, "/302": 302, "/503": 503}[r.URL.Path]
			if code == 429 {
				w.Header().Set("Retry-After", "7")
			}
			w.WriteHeader(code)
		}
	}))
	defer srv.Close()
	ctx := context.Background()

	cid := uuid.New()
	h, r := httpNode(t, srv, map[string]any{"method": "GET", "url": "http://HOST/ok", "credentialId": cid.String(),
		"query": []any{map[string]any{"name": "a", "value": "{{ $trigger.body.x }}"}}})
	r.Credentials = stubCreds{cid.String(): {Type: "http_bearer", Data: map[string]any{"token": "T"}}}
	res, err := h.Execute(ctx, r)
	if err != nil {
		t.Fatal(err)
	}
	out := res.Output.(map[string]any)
	body := out["body"].(map[string]any)
	if out["status"] != 200 || body["auth"] != "Bearer T" || body["q"] != "1" {
		t.Fatalf("output %v", out)
	}
	if _, ok := out["headers"].(map[string]any)["set-cookie"]; ok {
		t.Fatal("cookies must not be copied into output")
	}

	for _, tc := range []struct {
		path, method string
		class        Class
		retryAfter   time.Duration
	}{
		{"/429", "GET", Retryable, 7 * time.Second},
		{"/503", "POST", Retryable, 0},
		{"/500", "GET", Retryable, 0},
		{"/500", "POST", Permanent, 0},
		{"/404", "GET", Permanent, 0},
		{"/302", "GET", Permanent, 0},
	} {
		h, r := httpNode(t, srv, map[string]any{"method": tc.method, "url": "http://HOST" + tc.path})
		_, err := h.Execute(ctx, r)
		f := asFailure(t, err)
		if f.Class != tc.class || f.RetryAfter != tc.retryAfter {
			t.Errorf("%s %s: got %+v", tc.method, tc.path, f)
		}
	}

	// Timeout after the request was written: ambiguous.
	h, r = httpNode(t, srv, map[string]any{"method": "POST", "url": "http://HOST/slow", "body": map[string]any{"a": 1}})
	tctx, cancel := context.WithTimeout(ctx, 300*time.Millisecond)
	_, err = h.Execute(tctx, r)
	cancel()
	if f := asFailure(t, err); f.Class != Ambiguous || !f.Timeout {
		t.Fatalf("got %+v", f)
	}
	// Stop requested.
	h, r = httpNode(t, srv, map[string]any{"method": "GET", "url": "http://HOST/slow"})
	sctx, scancel := context.WithCancelCause(ctx)
	go func() { time.Sleep(200 * time.Millisecond); scancel(ErrStopRequested) }()
	if _, err = h.Execute(sctx, r); asFailure(t, err).Class != Cancelled {
		t.Fatalf("expected cancelled, got %v", err)
	}
	// Forbidden header, header injection, missing credential, api key placement, text body.
	for _, cfg := range []map[string]any{
		{"method": "GET", "url": "http://HOST/ok", "headers": []any{map[string]any{"name": "Host", "value": "x"}}},
		{"method": "GET", "url": "http://HOST/ok", "headers": []any{map[string]any{"name": "X-A", "value": "a\r\nB: c"}}},
		{"method": "GET", "url": "http://HOST/ok", "credentialId": uuid.NewString()},
		{"method": "GET", "url": "ftp://HOST/ok"},
	} {
		h, r := httpNode(t, srv, cfg)
		r.Credentials = stubCreds{}
		if _, err := h.Execute(ctx, r); asFailure(t, err).Class != Permanent {
			t.Errorf("%v: expected permanent failure", cfg)
		}
	}
	h, r = httpNode(t, srv, map[string]any{"method": "GET", "url": "http://HOST/ok", "credentialId": cid.String(), "credentialPlacement": map[string]any{"in": "query", "name": "k"}})
	r.Credentials = stubCreds{cid.String(): {Type: "api_key", Data: map[string]any{"key": "K"}}}
	if res, err := h.Execute(ctx, r); err != nil || res.Output.(map[string]any)["body"].(map[string]any)["key"] != "K" {
		t.Fatalf("api key placement: %v %v", res, err)
	}
	h, r = httpNode(t, srv, map[string]any{"method": "GET", "url": "http://HOST/text"})
	if res, err := h.Execute(ctx, r); err != nil || res.Output.(map[string]any)["body"] != "plain" {
		t.Fatalf("text body: %v %v", res, err)
	}
	if parseRetryAfter(time.Now().Add(time.Hour).UTC().Format(http.TimeFormat)) < 50*time.Minute {
		t.Fatal("http-date Retry-After not parsed")
	}
}

func TestEmailValidationWithoutNetwork(t *testing.T) {
	e := &Email{Default: SMTPSettings{Host: "127.0.0.1", Port: 1}}
	for _, cfg := range []map[string]any{
		{"to": []any{"bad"}, "subject": "s", "text": "t"},
		{"to": []any{"a@b.co"}, "subject": "line\r\nBcc: x@y.z", "text": "t"},
	} {
		if _, err := e.Execute(context.Background(), req(workflow.Node{Type: "email_notification", Config: cfg}, nil)); asFailure(t, err).Class != Permanent {
			t.Errorf("%v accepted", cfg)
		}
	}
	limited := &Email{Default: SMTPSettings{Host: "127.0.0.1", Port: 1}, RateLimit: func(context.Context, uuid.UUID) (int64, int64, error) { return 11, 10, nil }}
	_, err := limited.Execute(context.Background(), req(workflow.Node{Type: "email_notification", Config: map[string]any{"to": []any{"a@b.co"}, "subject": "s", "text": "t"}}, nil))
	if f := asFailure(t, err); f.Code != "rate-limited" || f.Class != Retryable {
		t.Fatalf("got %+v", f)
	}
	// Connection refused before anything was sent: safe to retry.
	_, err = e.Execute(context.Background(), req(workflow.Node{Type: "email_notification", Config: map[string]any{"to": []any{"a@b.co"}, "subject": "s", "text": "t"}}, nil))
	if f := asFailure(t, err); f.Class != Retryable {
		t.Fatalf("got %+v", f)
	}
	s := smtpFromCredential(map[string]any{"host": "h", "port": 587.0, "secure": false, "from": "a@b.co"})
	if s.TLS != "starttls" || s.Port != 587 {
		t.Fatalf("smtp settings %+v", s)
	}
	if s := smtpFromCredential(map[string]any{"host": "h", "port": 465.0, "secure": true}); s.TLS != "tls" {
		t.Fatalf("smtp tls %+v", s)
	}
}

func TestRegistry(t *testing.T) {
	r := NewRegistry(&HTTPRequest{}, &Email{})
	for _, typ := range []string{"condition", "transform", "merge", "log", "http_request", "email_notification"} {
		if _, ok := r.Lookup(typ, 1); !ok {
			t.Errorf("missing %s", typ)
		}
	}
	if _, ok := r.Lookup("delay", 1); ok {
		t.Error("delay must not be worker-executed")
	}
}
