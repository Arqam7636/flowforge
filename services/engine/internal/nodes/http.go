package nodes

import (
	"bytes"
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"mime"
	"net"
	"net/http"
	"net/http/httptrace"
	"net/url"
	"strconv"
	"strings"
	"time"
	"unicode/utf8"

	"flowforge/services/engine/internal/expr"
	"flowforge/services/engine/internal/nodes/httpclient"
	"flowforge/services/engine/internal/workflow"
)

// HTTPRequest executes http_request@1 through the SSRF-safe client.
type HTTPRequest struct {
	Client *httpclient.Client
}

// Headers the user may not set: they are controlled by the transport or would allow request
// smuggling / host confusion.
var forbiddenHeaders = map[string]bool{
	"host": true, "content-length": true, "transfer-encoding": true, "connection": true, "upgrade": true,
	"te": true, "trailer": true, "proxy-authorization": true, "proxy-connection": true, "keep-alive": true,
}

// responseHeaders are copied into the node output (others are omitted to bound output size and
// avoid echoing cookies).
var responseHeaders = []string{"content-type", "content-length", "etag", "location", "retry-after", "x-request-id", "last-modified"}

// Execute implements Handler.
func (h *HTTPRequest) Execute(ctx context.Context, req *Request) (*Result, error) {
	cfg := req.Node.Config
	method, _ := cfg["method"].(string)
	rawURL, err := expr.EvaluateString(cfg["url"], req.Scope)
	if err != nil {
		return nil, FromExprError(err)
	}
	u, err := url.Parse(rawURL)
	if err != nil {
		return nil, fail(Permanent, "invalid-url", "the resolved URL is not valid")
	}
	if err := httpclient.ValidateURL(u); err != nil {
		return nil, fail(Permanent, "destination-blocked", "%v", err)
	}
	if q, ok := cfg["query"].([]any); ok {
		values := u.Query()
		for _, item := range q {
			m, _ := item.(map[string]any)
			v, err := expr.EvaluateString(m["value"], req.Scope)
			if err != nil {
				return nil, FromExprError(err)
			}
			values.Add(fmt.Sprint(m["name"]), v)
		}
		u.RawQuery = values.Encode()
	}

	var body []byte
	if b, ok := cfg["body"]; ok && method != http.MethodGet {
		v, err := expr.Evaluate(b, req.Scope)
		if err != nil {
			return nil, FromExprError(err)
		}
		if body, err = expr.CheckSize(v, req.MaxOutputBytes); err != nil {
			return nil, FromExprError(err)
		}
	}

	httpReq, err := http.NewRequestWithContext(ctx, method, u.String(), bytes.NewReader(body))
	if err != nil {
		return nil, fail(Permanent, "invalid-request", "request could not be built")
	}
	httpReq.Header.Set("User-Agent", "FlowForge/1.0 (+workflow http_request)")
	if body != nil {
		httpReq.Header.Set("Content-Type", "application/json")
	}
	if hs, ok := cfg["headers"].([]any); ok {
		for _, item := range hs {
			m, _ := item.(map[string]any)
			name := fmt.Sprint(m["name"])
			if forbiddenHeaders[strings.ToLower(name)] {
				return nil, fail(Permanent, "invalid-header", "header %q cannot be set by workflows", name)
			}
			v, err := expr.EvaluateString(m["value"], req.Scope)
			if err != nil {
				return nil, FromExprError(err)
			}
			if strings.ContainsAny(v, "\r\n") {
				return nil, fail(Permanent, "invalid-header", "header %q contains a line break", name)
			}
			httpReq.Header.Add(name, v)
		}
	}
	if send, _ := cfg["sendIdempotencyKey"].(bool); send {
		// Stable across attempts of the same logical node execution, so cooperating servers can
		// deduplicate retries.
		httpReq.Header.Set("Idempotency-Key", req.NodeExecutionID.String())
	}
	if err := h.applyCredential(ctx, req, httpReq); err != nil {
		return nil, err
	}

	written := false
	trace := &httptrace.ClientTrace{WroteRequest: func(httptrace.WroteRequestInfo) { written = true }}
	httpReq = httpReq.WithContext(httptrace.WithClientTrace(ctx, trace))

	start := time.Now()
	resp, err := h.Client.Do(httpReq)
	if err != nil {
		return nil, classifyTransportError(ctx, err, written)
	}
	elapsed := time.Since(start)

	out := map[string]any{"status": resp.StatusCode, "headers": pickHeaders(resp.Header), "durationMs": elapsed.Milliseconds()}
	out["body"] = decodeBody(resp.Header.Get("Content-Type"), resp.Body, fmt.Sprint(cfg["responseFormat"]))
	if _, err := expr.CheckSize(out, req.MaxOutputBytes); err != nil {
		return nil, fail(Permanent, "output-too-large", "the response is larger than the node output limit")
	}

	if resp.StatusCode >= 200 && resp.StatusCode < 300 {
		return &Result{Output: out}, nil
	}
	f := classifyStatus(resp.StatusCode, workflow.IsIdempotent(req.Node))
	f.RetryAfter = parseRetryAfter(resp.Header.Get("Retry-After"))
	f.Details = map[string]any{"status": resp.StatusCode}
	return nil, f
}

func (h *HTTPRequest) applyCredential(ctx context.Context, req *Request, httpReq *http.Request) error {
	id, ok := req.Node.Config["credentialId"].(string)
	if !ok {
		return nil
	}
	credID, err := parseUUID(id)
	if err != nil {
		return fail(Permanent, "credential-unavailable", "credential reference is invalid")
	}
	cred, err := req.Credentials.Resolve(ctx, req.WorkspaceID, credID)
	if err != nil {
		return fail(Permanent, "credential-unavailable", "the referenced credential is missing, revoked or cannot be decrypted")
	}
	str := func(k string) string { s, _ := cred.Data[k].(string); return s }
	switch cred.Type {
	case "http_bearer":
		httpReq.Header.Set("Authorization", "Bearer "+str("token"))
	case "http_basic":
		httpReq.SetBasicAuth(str("username"), str("password"))
	case "api_key":
		in, name := "header", "X-API-Key"
		if p, ok := req.Node.Config["credentialPlacement"].(map[string]any); ok {
			in, _ = p["in"].(string)
			name, _ = p["name"].(string)
		}
		if in == "query" {
			q := httpReq.URL.Query()
			q.Set(name, str("key"))
			httpReq.URL.RawQuery = q.Encode()
		} else {
			httpReq.Header.Set(name, str("key"))
		}
	default:
		return fail(Permanent, "credential-type-mismatch", "credential of type %s cannot be used for HTTP requests", cred.Type)
	}
	return nil
}

func classifyTransportError(ctx context.Context, err error, written bool) *Failure {
	var blocked *httpclient.BlockedError
	if errors.As(err, &blocked) {
		code := blocked.Code
		if code == "" {
			code = "destination-blocked"
		}
		return fail(Permanent, code, "%s", blocked.Error())
	}
	if errors.Is(err, httpclient.ErrResponseTooLarge) {
		return fail(Permanent, "response-too-large", "the response exceeded the configured size limit")
	}
	if ctx.Err() != nil {
		if errors.Is(context.Cause(ctx), ErrStopRequested) || errors.Is(ctx.Err(), context.Canceled) {
			return fail(Cancelled, "cancelled", "the request was interrupted because the execution stopped")
		}
		f := fail(Retryable, "timeout", "the request exceeded the node timeout")
		f.Timeout = true
		if written {
			f.Class = Ambiguous
			f.Message = "the request was sent but no response arrived before the node timeout"
		}
		return f
	}
	var netErr net.Error
	if errors.As(err, &netErr) && netErr.Timeout() && written {
		return fail(Ambiguous, "response-timeout", "the request was sent but the response timed out")
	}
	if written {
		return fail(Ambiguous, "connection-lost", "the connection failed after the request was sent")
	}
	return fail(Retryable, "connection-failed", "could not connect to the destination")
}

// classifyStatus maps non-2xx statuses. Non-idempotent requests are only retried when the
// server explicitly signals the request was not processed (429, 503).
func classifyStatus(status int, idempotent bool) *Failure {
	switch {
	case status == http.StatusTooManyRequests || status == http.StatusServiceUnavailable:
		return fail(Retryable, "http-status", "the server responded %d", status)
	case status == http.StatusRequestTimeout || status >= 500:
		if idempotent {
			return fail(Retryable, "http-status", "the server responded %d", status)
		}
		return fail(Permanent, "http-status", "the server responded %d to a non-idempotent request; not retried automatically", status)
	case status >= 300 && status < 400:
		return fail(Permanent, "http-redirect", "the server responded %d; redirects are not followed", status)
	default:
		return fail(Permanent, "http-status", "the server responded %d", status)
	}
}

func parseRetryAfter(v string) time.Duration {
	if v == "" {
		return 0
	}
	if secs, err := strconv.Atoi(strings.TrimSpace(v)); err == nil && secs >= 0 {
		return time.Duration(secs) * time.Second
	}
	if t, err := http.ParseTime(v); err == nil {
		if d := time.Until(t); d > 0 {
			return d
		}
	}
	return 0
}

func pickHeaders(h http.Header) map[string]any {
	out := map[string]any{}
	for _, k := range responseHeaders {
		if v := h.Get(k); v != "" {
			out[k] = v
		}
	}
	return out
}

func decodeBody(contentType string, body []byte, format string) any {
	if len(body) == 0 {
		return nil
	}
	mt, _, _ := mime.ParseMediaType(contentType)
	isJSON := mt == "application/json" || strings.HasSuffix(mt, "+json")
	if format == "json" || (format != "text" && isJSON) {
		var v any
		if json.Unmarshal(body, &v) == nil {
			return v
		}
	}
	if !utf8.Valid(body) {
		return strings.ToValidUTF8(string(body), "�")
	}
	return string(body)
}
