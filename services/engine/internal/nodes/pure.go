package nodes

import (
	"context"
	"regexp"
	"sort"
	"strings"

	"flowforge/services/engine/internal/expr"
)

// Condition evaluates the structured condition; the selected handle is derived from
// output.result by the orchestrator.
func Condition(_ context.Context, req *Request) (*Result, error) {
	ok, err := expr.EvaluateCondition(req.Node.Config["condition"], req.Scope)
	if err != nil {
		return nil, FromExprError(err)
	}
	return &Result{Output: map[string]any{"result": ok}}, nil
}

// Transform evaluates the declarative output mapping.
func Transform(_ context.Context, req *Request) (*Result, error) {
	v, err := expr.Evaluate(req.Node.Config["output"], req.Scope)
	if err != nil {
		return nil, FromExprError(err)
	}
	if _, err := expr.CheckSize(v, req.MaxOutputBytes); err != nil {
		return nil, FromExprError(err)
	}
	return &Result{Output: v}, nil
}

// Merge implements the all-resolved join: successful branches in source-node-id order, and the
// ids of branches that were skipped (or otherwise produced no output).
func Merge(_ context.Context, req *Request) (*Result, error) {
	inputs := append([]Input(nil), req.Inputs...)
	sort.Slice(inputs, func(i, j int) bool { return inputs[i].NodeID < inputs[j].NodeID })
	branches := []any{}
	skipped := []any{}
	for _, in := range inputs {
		if in.State == "SUCCEEDED" {
			branches = append(branches, map[string]any{"node": in.NodeID, "output": in.Output})
		} else {
			skipped = append(skipped, in.NodeID)
		}
	}
	out := map[string]any{"branches": branches, "skipped": skipped}
	if _, err := expr.CheckSize(out, req.MaxOutputBytes); err != nil {
		return nil, FromExprError(err)
	}
	return &Result{Output: out}, nil
}

const maxLogBytes = 4096

var sensitiveKey = regexp.MustCompile(`(?i)(pass(word|wd)?|secret|token|authori[sz]ation|api[-_]?key|cookie|credential|private[-_]?key|session)`)

// Redact replaces values under sensitive-looking keys. Key-name redaction cannot detect every
// secret (an arbitrary string may itself be sensitive), which is why log output is also bounded
// and credentials are never placed into the expression scope.
func Redact(v any) any {
	switch t := v.(type) {
	case map[string]any:
		out := make(map[string]any, len(t))
		for k, val := range t {
			if sensitiveKey.MatchString(k) {
				out[k] = "[REDACTED]"
			} else {
				out[k] = Redact(val)
			}
		}
		return out
	case []any:
		out := make([]any, len(t))
		for i, x := range t {
			out[i] = Redact(x)
		}
		return out
	case string:
		return redactInline(t)
	}
	return v
}

var bearerPattern = regexp.MustCompile(`(?i)(bearer|basic)\s+[A-Za-z0-9._~+/=-]{8,}`)

func redactInline(s string) string {
	return bearerPattern.ReplaceAllString(s, "$1 [REDACTED]")
}

// Log records a bounded, redacted diagnostic message.
func Log(_ context.Context, req *Request) (*Result, error) {
	level, _ := req.Node.Config["level"].(string)
	if level == "" {
		level = "info"
	}
	msg, err := expr.EvaluateString(req.Node.Config["message"], req.Scope)
	if err != nil {
		return nil, FromExprError(err)
	}
	msg = redactInline(msg)
	if len(msg) > 2000 {
		msg = truncateUTF8(msg, 2000) + "…"
	}
	out := map[string]any{"level": level, "message": msg}
	if f, ok := req.Node.Config["fields"]; ok {
		fields, err := expr.Evaluate(f, req.Scope)
		if err != nil {
			return nil, FromExprError(err)
		}
		red := Redact(fields)
		if b, err := expr.CheckSize(red, maxLogBytes-len(msg)); err == nil && len(b) > 0 {
			out["fields"] = red
		} else {
			out["fields"] = map[string]any{"_truncated": true}
		}
	}
	req.Log.Info("workflow log", "level", level, "message", msg)
	return &Result{Output: out, LogEvent: out}, nil
}

func truncateUTF8(s string, n int) string {
	if len(s) <= n {
		return s
	}
	// Cutting may split a multi-byte rune; drop the invalid tail.
	return strings.ToValidUTF8(s[:n], "")
}
