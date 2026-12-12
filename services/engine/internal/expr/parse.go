// Package expr implements FlowForge value expressions (docs/architecture/expressions.md):
// templates with references, declarative $-operations and structured conditions. Nothing here
// executes user code; evaluation is a single bounded pass over the expression tree.
package expr

import (
	"bytes"
	"encoding/json"
	"fmt"
	"strings"
)

const (
	// MaxDepth bounds nesting of operations, objects and arrays.
	MaxDepth = 16
	// MaxPathSegments bounds the number of path segments after a reference root.
	MaxPathSegments = 32
)

// Root identifies what a reference points at.
type Root string

const (
	RootTrigger Root = "trigger"
	RootNodes   Root = "nodes"
	RootVars    Root = "vars"
)

// Segment is one step of a reference path: an object key or an array index.
type Segment struct {
	Key     string
	Index   int
	IsIndex bool
}

// Reference is a parsed `$trigger…`, `$nodes.<id>.output…` or `$vars…` reference.
type Reference struct {
	Root   Root
	NodeID string
	Path   []Segment
	Text   string
}

// Placeholder is a `{{ reference [?? default] }}` occurrence inside a template.
type Placeholder struct {
	Ref        Reference
	HasDefault bool
	Default    any
}

// Part is either literal text or a placeholder.
type Part struct {
	Text        string
	Placeholder *Placeholder
}

// SyntaxError describes an invalid template.
type SyntaxError struct {
	Message  string
	Position int
}

func (e *SyntaxError) Error() string {
	return fmt.Sprintf("%s (at offset %d)", e.Message, e.Position)
}

// Operations maps supported operation names to their arity class.
var Operations = map[string]string{
	"$literal":  "literal",
	"$concat":   "variadic",
	"$coalesce": "variadic",
	"$lower":    "unary",
	"$upper":    "unary",
	"$trim":     "unary",
	"$length":   "unary",
	"$toString": "unary",
	"$toNumber": "unary",
	"$add":      "binary",
	"$sub":      "binary",
	"$mul":      "binary",
	"$div":      "binary",
	"$round":    "binary",
}

type cursor struct {
	src string
	pos int
}

func (c *cursor) peek() byte {
	if c.pos < len(c.src) {
		return c.src[c.pos]
	}
	return 0
}

func (c *cursor) hasPrefix(s string) bool { return strings.HasPrefix(c.src[c.pos:], s) }

func (c *cursor) skipSpaces() {
	for c.pos < len(c.src) && isSpace(c.src[c.pos]) {
		c.pos++
	}
}

func isSpace(b byte) bool {
	return b == ' ' || b == '\t' || b == '\n' || b == '\r' || b == '\f' || b == '\v'
}

func isIdentStart(b byte) bool { return b == '_' || (b >= 'a' && b <= 'z') || (b >= 'A' && b <= 'Z') }

func isIdentPart(b byte) bool { return isIdentStart(b) || (b >= '0' && b <= '9') }

func (c *cursor) fail(msg string) error { return &SyntaxError{Message: msg, Position: c.pos} }

func (c *cursor) ident() (string, bool) {
	if !isIdentStart(c.peek()) {
		return "", false
	}
	start := c.pos
	for c.pos < len(c.src) && isIdentPart(c.src[c.pos]) {
		c.pos++
	}
	return c.src[start:c.pos], true
}

func (c *cursor) nodeID() (string, bool) {
	b := c.peek()
	if b < 'a' || b > 'z' {
		return "", false
	}
	start := c.pos
	for c.pos < len(c.src) && c.pos-start < 64 {
		ch := c.src[c.pos]
		if (ch >= 'a' && ch <= 'z') || (ch >= '0' && ch <= '9') || ch == '_' {
			c.pos++
			continue
		}
		break
	}
	return c.src[start:c.pos], true
}

func (c *cursor) jsonString() (string, error) {
	start := c.pos
	if c.peek() != '"' {
		return "", c.fail("expected string literal")
	}
	c.pos++
	for c.pos < len(c.src) {
		switch c.src[c.pos] {
		case '\\':
			c.pos += 2
			continue
		case '"':
			c.pos++
			var s string
			if err := json.Unmarshal([]byte(c.src[start:c.pos]), &s); err != nil {
				return "", c.fail("invalid string literal")
			}
			return s, nil
		}
		c.pos++
	}
	return "", c.fail("unterminated string literal")
}

// jsonLiteral reads exactly one JSON value (the `?? default`).
func (c *cursor) jsonLiteral() (any, error) {
	dec := json.NewDecoder(strings.NewReader(c.src[c.pos:]))
	var v any
	if err := dec.Decode(&v); err != nil {
		return nil, c.fail("default must be a JSON literal")
	}
	consumed := int(dec.InputOffset())
	// json.Decoder accepts a bare number followed by letters only as two tokens; reject "1abc".
	if next := c.pos + consumed; next < len(c.src) && isIdentPart(c.src[next]) {
		return nil, c.fail("default must be a JSON literal")
	}
	c.pos += consumed
	return v, nil
}

func (c *cursor) reference() (Reference, error) {
	start := c.pos
	if c.peek() != '$' {
		return Reference{}, c.fail("reference must start with $trigger, $nodes or $vars")
	}
	c.pos++
	name, _ := c.ident()
	ref := Reference{}
	switch name {
	case "trigger":
		ref.Root = RootTrigger
	case "vars":
		ref.Root = RootVars
	case "nodes":
		ref.Root = RootNodes
		if c.peek() != '.' {
			return Reference{}, c.fail("expected .<nodeId> after $nodes")
		}
		c.pos++
		id, ok := c.nodeID()
		if !ok || isIdentPart(c.peek()) {
			return Reference{}, c.fail("invalid node id in reference")
		}
		ref.NodeID = id
		if !c.hasPrefix(".output") {
			return Reference{}, c.fail("node references must continue with .output")
		}
		c.pos += len(".output")
		if isIdentPart(c.peek()) {
			return Reference{}, c.fail("node references must continue with .output")
		}
	default:
		return Reference{}, c.fail("reference must start with $trigger, $nodes or $vars")
	}

	for {
		switch c.peek() {
		case '.':
			c.pos++
			key, ok := c.ident()
			if !ok {
				return Reference{}, c.fail(`expected property name after "."`)
			}
			ref.Path = append(ref.Path, Segment{Key: key})
		case '[':
			c.pos++
			if c.peek() == '"' {
				key, err := c.jsonString()
				if err != nil {
					return Reference{}, err
				}
				ref.Path = append(ref.Path, Segment{Key: key})
			} else {
				idx, ok := c.index()
				if !ok {
					return Reference{}, c.fail("index must be a non-negative integer or a string literal")
				}
				ref.Path = append(ref.Path, Segment{Index: idx, IsIndex: true})
			}
			if c.peek() != ']' {
				return Reference{}, c.fail(`expected "]"`)
			}
			c.pos++
		default:
			ref.Text = c.src[start:c.pos]
			return ref, nil
		}
		if len(ref.Path) > MaxPathSegments {
			return Reference{}, c.fail(fmt.Sprintf("reference exceeds %d path segments", MaxPathSegments))
		}
	}
}

// index matches /^(?:0|[1-9]\d{0,8})/ exactly like the TypeScript parser.
func (c *cursor) index() (int, bool) {
	b := c.peek()
	if b < '0' || b > '9' {
		return 0, false
	}
	if b == '0' {
		c.pos++
		return 0, true
	}
	n := 0
	digits := 0
	for c.pos < len(c.src) && digits < 9 {
		ch := c.src[c.pos]
		if ch < '0' || ch > '9' {
			break
		}
		n = n*10 + int(ch-'0')
		c.pos++
		digits++
	}
	return n, true
}

// ParseTemplate splits a template string into literal text and placeholders.
func ParseTemplate(src string) ([]Part, error) {
	var parts []Part
	c := &cursor{src: src}
	textStart := 0
	for c.pos < len(src) {
		if !c.hasPrefix("{{") {
			c.pos++
			continue
		}
		if c.pos > textStart {
			parts = append(parts, Part{Text: src[textStart:c.pos]})
		}
		c.pos += 2
		c.skipSpaces()
		ref, err := c.reference()
		if err != nil {
			return nil, err
		}
		c.skipSpaces()
		ph := &Placeholder{Ref: ref}
		if c.hasPrefix("??") {
			c.pos += 2
			c.skipSpaces()
			def, err := c.jsonLiteral()
			if err != nil {
				return nil, err
			}
			ph.HasDefault = true
			ph.Default = def
			c.skipSpaces()
		}
		if !c.hasPrefix("}}") {
			return nil, c.fail(`expected "}}" to close placeholder`)
		}
		c.pos += 2
		parts = append(parts, Part{Placeholder: ph})
		textStart = c.pos
	}
	if textStart < len(src) {
		parts = append(parts, Part{Text: src[textStart:]})
	}
	return parts, nil
}

// RefAt is a reference found at a JSON pointer inside an expression.
type RefAt struct {
	Ref  Reference
	Path string
}

// Issue is a syntax problem found at a JSON pointer inside an expression.
type Issue struct {
	Message string
	Path    string
}

// Analysis is the static view of an expression used by validation.
type Analysis struct {
	Refs   []RefAt
	Issues []Issue
}

func pointerEscape(s string) string {
	return strings.ReplaceAll(strings.ReplaceAll(s, "~", "~0"), "/", "~1")
}

// Analyze walks an expression (decoded JSON) collecting references and syntax issues.
// It mirrors analyzeExpression in packages/workflow-schema/src/expressions.ts.
func Analyze(value any, basePath string) Analysis {
	var a Analysis
	var visit func(v any, path string, depth int)
	visit = func(v any, path string, depth int) {
		if depth > MaxDepth {
			a.Issues = append(a.Issues, Issue{Message: fmt.Sprintf("expression exceeds maximum depth %d", MaxDepth), Path: path})
			return
		}
		switch t := v.(type) {
		case string:
			parts, err := ParseTemplate(t)
			if err != nil {
				a.Issues = append(a.Issues, Issue{Message: err.Error(), Path: path})
				return
			}
			for _, p := range parts {
				if p.Placeholder != nil {
					a.Refs = append(a.Refs, RefAt{Ref: p.Placeholder.Ref, Path: path})
				}
			}
		case []any:
			for i, item := range t {
				visit(item, fmt.Sprintf("%s/%d", path, i), depth+1)
			}
		case map[string]any:
			if op, arg, ok := singleDollarKey(t); ok {
				argPath := path + "/" + pointerEscape(op)
				arity, known := Operations[op]
				if !known {
					a.Issues = append(a.Issues, Issue{Message: "unknown operation " + op, Path: path})
					return
				}
				switch arity {
				case "literal":
					return
				case "unary":
					visit(arg, argPath, depth+1)
					return
				}
				list, isList := arg.([]any)
				if !isList {
					a.Issues = append(a.Issues, Issue{Message: op + " expects an array of arguments", Path: argPath})
					return
				}
				if arity == "binary" && len(list) != 2 {
					a.Issues = append(a.Issues, Issue{Message: op + " expects exactly 2 arguments", Path: argPath})
					return
				}
				if arity == "variadic" && (len(list) < 1 || len(list) > 50) {
					a.Issues = append(a.Issues, Issue{Message: op + " expects 1 to 50 arguments", Path: argPath})
					return
				}
				visit(list, argPath, depth+1)
				return
			}
			for _, k := range sortedKeys(t) {
				visit(t[k], path+"/"+pointerEscape(k), depth+1)
			}
		}
	}
	visit(value, basePath, 1)
	return a
}

func singleDollarKey(m map[string]any) (string, any, bool) {
	if len(m) != 1 {
		return "", nil, false
	}
	for k, v := range m {
		if strings.HasPrefix(k, "$") {
			return k, v, true
		}
	}
	return "", nil, false
}

// compactJSON encodes v without HTML escaping (interpolation must not rewrite '<', '>' or '&').
func compactJSON(v any) (string, error) {
	var buf bytes.Buffer
	enc := json.NewEncoder(&buf)
	enc.SetEscapeHTML(false)
	if err := enc.Encode(v); err != nil {
		return "", err
	}
	return strings.TrimSuffix(buf.String(), "\n"), nil
}
