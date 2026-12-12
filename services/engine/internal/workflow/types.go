package workflow

import (
	"encoding/json"
	"fmt"
)

// RetryPolicy is a node's retry configuration (maxAttempts includes the first attempt).
type RetryPolicy struct {
	MaxAttempts       int      `json:"maxAttempts"`
	InitialDelayMs    *int64   `json:"initialDelayMs,omitempty"`
	MaxDelayMs        *int64   `json:"maxDelayMs,omitempty"`
	BackoffMultiplier *float64 `json:"backoffMultiplier,omitempty"`
	Jitter            string   `json:"jitter,omitempty"`
}

// Node is one executable step.
type Node struct {
	ID          string         `json:"id"`
	Type        string         `json:"type"`
	TypeVersion int            `json:"typeVersion"`
	Name        string         `json:"name,omitempty"`
	Config      map[string]any `json:"config"`
	RetryPolicy *RetryPolicy   `json:"retryPolicy,omitempty"`
	TimeoutMs   *int64         `json:"timeoutMs,omitempty"`
}

// Edge connects a source handle to a target handle.
type Edge struct {
	ID           string `json:"id"`
	Source       string `json:"source"`
	Target       string `json:"target"`
	SourceHandle string `json:"sourceHandle"`
	TargetHandle string `json:"targetHandle"`
}

// Settings are workflow-level options.
type Settings struct {
	TimeoutMs        *int64         `json:"timeoutMs,omitempty"`
	MaxParallelNodes *int           `json:"maxParallelNodes,omitempty"`
	Variables        map[string]any `json:"variables,omitempty"`
}

// Definition is the executable workflow (schemaVersion 1).
type Definition struct {
	SchemaVersion int       `json:"schemaVersion"`
	Nodes         []Node    `json:"nodes"`
	Edges         []Edge    `json:"edges"`
	Settings      *Settings `json:"settings,omitempty"`
}

// Defaults applied when the definition omits a value.
const (
	DefaultWorkflowTimeoutMs = int64(24 * 60 * 60 * 1000)
	DefaultMaxParallelNodes  = 8
	DefaultInitialDelayMs    = int64(1000)
	DefaultMaxDelayMs        = int64(30000)
	DefaultBackoffMultiplier = 2.0
)

// TimeoutMs returns the workflow deadline duration in milliseconds.
func (d *Definition) TimeoutMs() int64 {
	if d.Settings != nil && d.Settings.TimeoutMs != nil {
		return *d.Settings.TimeoutMs
	}
	return DefaultWorkflowTimeoutMs
}

// MaxParallelNodes returns the per-execution parallelism requested by the workflow.
func (d *Definition) MaxParallelNodes() int {
	if d.Settings != nil && d.Settings.MaxParallelNodes != nil {
		return *d.Settings.MaxParallelNodes
	}
	return DefaultMaxParallelNodes
}

// Variables returns workflow variables (never nil).
func (d *Definition) Variables() map[string]any {
	if d.Settings == nil || d.Settings.Variables == nil {
		return map[string]any{}
	}
	return d.Settings.Variables
}

// NodeByID returns the node with the given id.
func (d *Definition) NodeByID(id string) (*Node, bool) {
	for i := range d.Nodes {
		if d.Nodes[i].ID == id {
			return &d.Nodes[i], true
		}
	}
	return nil, false
}

// MaxAttempts returns the configured attempts (1 when no retry policy).
func (n *Node) MaxAttempts() int {
	if n.RetryPolicy == nil || n.RetryPolicy.MaxAttempts < 1 {
		return 1
	}
	return n.RetryPolicy.MaxAttempts
}

// Parse decodes a definition and runs full validation. The engine never executes a definition
// that fails validation, even though the API validated it on publish.
func Parse(raw []byte, limits Limits) (*Definition, Result, error) {
	doc, err := decodeJSON(raw)
	if err != nil {
		return nil, Result{}, fmt.Errorf("decode definition: %w", err)
	}
	res := Validate(doc, limits)
	if !res.Valid {
		return nil, res, nil
	}
	var def Definition
	if err := json.Unmarshal(raw, &def); err != nil {
		return nil, Result{}, fmt.Errorf("decode definition: %w", err)
	}
	return &def, res, nil
}
