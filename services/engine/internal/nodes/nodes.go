// Package nodes contains the worker-executed node handlers. Handlers are versioned by
// (type, typeVersion), receive only durable inputs (trigger output, ancestor outputs,
// variables) and report failures with an explicit retry classification.
package nodes

import (
	"context"
	"errors"
	"fmt"
	"log/slog"
	"time"

	"github.com/google/uuid"

	"flowforge/services/engine/internal/expr"
	"flowforge/services/engine/internal/workflow"
)

// Class is the retry classification of a failure.
type Class string

const (
	// Retryable failures may be retried while attempts remain (transient network/server errors).
	Retryable Class = "retryable"
	// Permanent failures never retry (validation, authorization, configuration, 4xx).
	Permanent Class = "permanent"
	// Ambiguous failures happened after a request may have been processed; they retry only for
	// idempotent operations and otherwise become OUTCOME_UNKNOWN.
	Ambiguous Class = "ambiguous"
	// Cancelled means the execution stopped while the handler ran.
	Cancelled Class = "cancelled"
)

// Failure is a classified node error. Messages must never contain secrets.
type Failure struct {
	Class      Class
	Code       string
	Message    string
	RetryAfter time.Duration
	// Timeout marks failures caused by the node timeout (reported as TIMED_OUT when final).
	Timeout bool
	Details map[string]any
}

func (f *Failure) Error() string { return fmt.Sprintf("%s (%s): %s", f.Code, f.Class, f.Message) }

func fail(class Class, code, format string, args ...any) *Failure {
	return &Failure{Class: class, Code: code, Message: fmt.Sprintf(format, args...)}
}

// FromExprError converts an expression evaluation error into a permanent failure.
func FromExprError(err error) *Failure {
	var ee *expr.EvalError
	if errors.As(err, &ee) {
		return &Failure{Class: Permanent, Code: ee.Code, Message: ee.Message}
	}
	return &Failure{Class: Permanent, Code: "invalid-expression", Message: err.Error()}
}

// Input is a direct predecessor of the node (used by merge).
type Input struct {
	NodeID string
	State  string
	Output any
}

// Credential is a decrypted credential. Data must never be logged or returned.
type Credential struct {
	ID   uuid.UUID
	Type string
	Data map[string]any
}

// CredentialSource resolves workspace-scoped credentials.
type CredentialSource interface {
	Resolve(ctx context.Context, workspaceID, credentialID uuid.UUID) (*Credential, error)
}

// Request is everything a handler may read.
type Request struct {
	ExecutionID     uuid.UUID
	NodeExecutionID uuid.UUID
	WorkspaceID     uuid.UUID
	Node            *workflow.Node
	Attempt         int
	Scope           *expr.Scope
	Inputs          []Input
	Credentials     CredentialSource
	MaxOutputBytes  int
	Log             *slog.Logger
}

// Result is a successful handler result.
type Result struct {
	Output any
	// LogEvent, when set, is persisted as a node.log execution event.
	LogEvent map[string]any
}

// Handler executes one node type version.
type Handler interface {
	Execute(ctx context.Context, req *Request) (*Result, error)
}

// HandlerFunc adapts a function.
type HandlerFunc func(ctx context.Context, req *Request) (*Result, error)

// Execute calls f.
func (f HandlerFunc) Execute(ctx context.Context, req *Request) (*Result, error) { return f(ctx, req) }

// Registry maps "type@version" to handlers.
type Registry struct {
	handlers map[string]Handler
}

// NewRegistry builds the registry of worker-executed nodes.
func NewRegistry(http Handler, email Handler) *Registry {
	return &Registry{handlers: map[string]Handler{
		"condition@1":          HandlerFunc(Condition),
		"transform@1":          HandlerFunc(Transform),
		"merge@1":              HandlerFunc(Merge),
		"log@1":                HandlerFunc(Log),
		"http_request@1":       http,
		"email_notification@1": email,
	}}
}

// Lookup returns the handler for a node.
func (r *Registry) Lookup(typ string, version int) (Handler, bool) {
	h, ok := r.handlers[fmt.Sprintf("%s@%d", typ, version)]
	return h, ok && h != nil
}
