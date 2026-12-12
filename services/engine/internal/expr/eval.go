package expr

import (
	"encoding/json"
	"fmt"
	"math"
	"reflect"
	"regexp"
	"sort"
	"strconv"
	"strings"
	"unicode/utf8"
)

// Error codes produced at evaluation time. All are permanent (non-retryable) node errors.
const (
	CodeMissingValue      = "missing-value"
	CodeInvalidArgument   = "invalid-argument"
	CodeInvalidExpression = "invalid-expression"
	CodeTooDeep           = "expression-too-deep"
	CodeTooLarge          = "expression-result-too-large"
)

// EvalError is returned for every evaluation failure.
type EvalError struct {
	Code    string
	Message string
}

func (e *EvalError) Error() string { return e.Code + ": " + e.Message }

func evalErr(code, format string, args ...any) error {
	return &EvalError{Code: code, Message: fmt.Sprintf(format, args...)}
}

// Scope is the data an expression may read. Nodes must contain only the outputs of ancestors of
// the evaluating node; anything else is indistinguishable from a missing value.
type Scope struct {
	Trigger any
	Nodes   map[string]any
	Vars    map[string]any
}

type missingT struct{}

// missing marks an absent value (distinct from JSON null).
var missing = missingT{}

func isMissing(v any) bool { _, ok := v.(missingT); return ok }

// Lookup resolves a reference against the scope; ok is false when the value is missing.
func (s *Scope) Lookup(ref Reference) (any, bool) {
	var cur any
	switch ref.Root {
	case RootTrigger:
		cur = s.Trigger
	case RootVars:
		cur = toAnyMap(s.Vars)
	case RootNodes:
		v, ok := s.Nodes[ref.NodeID]
		if !ok {
			return nil, false
		}
		cur = v
	default:
		return nil, false
	}
	if cur == nil && ref.Root != RootNodes && len(ref.Path) > 0 {
		return nil, false
	}
	for _, seg := range ref.Path {
		switch c := cur.(type) {
		case map[string]any:
			if seg.IsIndex {
				return nil, false
			}
			v, ok := c[seg.Key]
			if !ok {
				return nil, false
			}
			cur = v
		case []any:
			if !seg.IsIndex || seg.Index >= len(c) {
				return nil, false
			}
			cur = c[seg.Index]
		default:
			return nil, false
		}
	}
	return cur, true
}

func toAnyMap(m map[string]any) any {
	if m == nil {
		return map[string]any{}
	}
	return m
}

// Evaluate resolves an expression (decoded JSON) to a JSON value.
func Evaluate(expression any, scope *Scope) (any, error) {
	v, err := eval(expression, scope, 1, false)
	if err != nil {
		return nil, err
	}
	if isMissing(v) {
		return nil, evalErr(CodeMissingValue, "expression resolved to a missing value")
	}
	return v, nil
}

// EvaluateString evaluates and converts the result with template interpolation rules.
func EvaluateString(expression any, scope *Scope) (string, error) {
	v, err := Evaluate(expression, scope)
	if err != nil {
		return "", err
	}
	return interpolate(v)
}

// CheckSize enforces a maximum encoded size on an evaluated value.
func CheckSize(v any, maxBytes int) ([]byte, error) {
	b, err := json.Marshal(v)
	if err != nil {
		return nil, evalErr(CodeInvalidExpression, "result is not JSON-serialisable: %v", err)
	}
	if len(b) > maxBytes {
		return nil, evalErr(CodeTooLarge, "result is %d bytes; the limit is %d", len(b), maxBytes)
	}
	return b, nil
}

// eval walks the expression. In lenient mode a missing reference yields the missing sentinel
// instead of an error (used by $coalesce arguments and exists/not_exists operands).
func eval(v any, scope *Scope, depth int, lenient bool) (any, error) {
	if depth > MaxDepth {
		return nil, evalErr(CodeTooDeep, "expression exceeds maximum depth %d", MaxDepth)
	}
	switch t := v.(type) {
	case string:
		return evalTemplate(t, scope, lenient)
	case []any:
		out := make([]any, len(t))
		for i, item := range t {
			r, err := eval(item, scope, depth+1, false)
			if err != nil {
				return nil, err
			}
			out[i] = r
		}
		return out, nil
	case map[string]any:
		if op, arg, ok := singleDollarKey(t); ok {
			return evalOperation(op, arg, scope, depth)
		}
		out := make(map[string]any, len(t))
		for _, k := range sortedKeys(t) {
			r, err := eval(t[k], scope, depth+1, false)
			if err != nil {
				return nil, err
			}
			out[k] = r
		}
		return out, nil
	default:
		return v, nil
	}
}

func evalTemplate(src string, scope *Scope, lenient bool) (any, error) {
	if !strings.Contains(src, "{{") {
		return src, nil
	}
	parts, err := ParseTemplate(src)
	if err != nil {
		return nil, evalErr(CodeInvalidExpression, "%v", err)
	}
	resolve := func(p *Placeholder) (any, error) {
		if v, ok := scope.Lookup(p.Ref); ok {
			return v, nil
		}
		if p.HasDefault {
			return p.Default, nil
		}
		if lenient {
			return missing, nil
		}
		return nil, evalErr(CodeMissingValue, "%s has no value", p.Ref.Text)
	}
	// A template that is exactly one placeholder (ignoring surrounding whitespace) keeps the
	// referenced value's JSON type.
	var only *Placeholder
	nonSpace := 0
	for _, p := range parts {
		if p.Placeholder != nil {
			only = p.Placeholder
			nonSpace++
		} else if strings.TrimSpace(p.Text) != "" {
			nonSpace += 2
		}
	}
	if nonSpace == 1 && only != nil {
		return resolve(only)
	}
	var b strings.Builder
	for _, p := range parts {
		if p.Placeholder == nil {
			b.WriteString(p.Text)
			continue
		}
		v, err := resolve(p.Placeholder)
		if err != nil {
			return nil, err
		}
		if isMissing(v) {
			return missing, nil
		}
		s, err := interpolate(v)
		if err != nil {
			return nil, err
		}
		b.WriteString(s)
	}
	return b.String(), nil
}

// interpolate converts a value to text: strings as-is, numbers/booleans as JSON text, null as
// the empty string, arrays/objects as compact JSON.
func interpolate(v any) (string, error) {
	switch t := v.(type) {
	case nil:
		return "", nil
	case string:
		return t, nil
	case missingT:
		return "", evalErr(CodeMissingValue, "value is missing")
	default:
		s, err := compactJSON(t)
		if err != nil {
			return "", evalErr(CodeInvalidArgument, "value cannot be converted to text: %v", err)
		}
		return s, nil
	}
}

var decimal = regexp.MustCompile(`^-?(?:\d+(?:\.\d*)?|\.\d+)(?:[eE][+-]?\d+)?$`)

func evalOperation(op string, arg any, scope *Scope, depth int) (any, error) {
	arity, known := Operations[op]
	if !known {
		return nil, evalErr(CodeInvalidExpression, "unknown operation %s", op)
	}
	if arity == "literal" {
		return arg, nil
	}
	if arity == "unary" {
		v, err := eval(arg, scope, depth+1, false)
		if err != nil {
			return nil, err
		}
		return unary(op, v)
	}
	list, ok := arg.([]any)
	if !ok {
		return nil, evalErr(CodeInvalidExpression, "%s expects an array of arguments", op)
	}
	if op == "$coalesce" {
		for _, item := range list {
			v, err := eval(item, scope, depth+2, true)
			if err != nil {
				return nil, err
			}
			if !isMissing(v) && v != nil {
				return v, nil
			}
		}
		return nil, nil
	}
	args := make([]any, len(list))
	for i, item := range list {
		v, err := eval(item, scope, depth+2, false)
		if err != nil {
			return nil, err
		}
		args[i] = v
	}
	if op == "$concat" {
		var b strings.Builder
		for _, a := range args {
			s, err := interpolate(a)
			if err != nil {
				return nil, err
			}
			b.WriteString(s)
		}
		return b.String(), nil
	}
	if len(args) != 2 {
		return nil, evalErr(CodeInvalidExpression, "%s expects exactly 2 arguments", op)
	}
	x, xok := args[0].(float64)
	y, yok := args[1].(float64)
	if !xok || !yok {
		return nil, evalErr(CodeInvalidArgument, "%s expects numbers", op)
	}
	var r float64
	switch op {
	case "$add":
		r = x + y
	case "$sub":
		r = x - y
	case "$mul":
		r = x * y
	case "$div":
		if y == 0 {
			return nil, evalErr(CodeInvalidArgument, "division by zero")
		}
		r = x / y
	case "$round":
		if y != math.Trunc(y) || y < 0 || y > 10 {
			return nil, evalErr(CodeInvalidArgument, "$round digits must be an integer between 0 and 10")
		}
		p := math.Pow(10, y)
		r = math.Round(x*p) / p // math.Round rounds half away from zero
	}
	if math.IsInf(r, 0) || math.IsNaN(r) {
		return nil, evalErr(CodeInvalidArgument, "%s produced a non-finite number", op)
	}
	return r, nil
}

func unary(op string, v any) (any, error) {
	switch op {
	case "$lower", "$upper", "$trim":
		s, ok := v.(string)
		if !ok {
			return nil, evalErr(CodeInvalidArgument, "%s expects a string", op)
		}
		switch op {
		case "$lower":
			return strings.ToLower(s), nil
		case "$upper":
			return strings.ToUpper(s), nil
		default:
			return strings.TrimSpace(s), nil
		}
	case "$length":
		switch t := v.(type) {
		case string:
			return float64(utf8.RuneCountInString(t)), nil
		case []any:
			return float64(len(t)), nil
		case map[string]any:
			return float64(len(t)), nil
		}
		return nil, evalErr(CodeInvalidArgument, "$length expects a string, array or object")
	case "$toString":
		return interpolate(v)
	case "$toNumber":
		switch t := v.(type) {
		case float64:
			return t, nil
		case string:
			if decimal.MatchString(t) {
				if f, err := strconv.ParseFloat(t, 64); err == nil && !math.IsInf(f, 0) {
					return f, nil
				}
			}
		}
		return nil, evalErr(CodeInvalidArgument, "$toNumber expects a number or a decimal string")
	}
	return nil, evalErr(CodeInvalidExpression, "unknown operation %s", op)
}

// EvaluateCondition evaluates a structured condition (expressions.md §6).
func EvaluateCondition(cond any, scope *Scope) (bool, error) {
	return evalCondition(cond, scope, 1)
}

func evalCondition(cond any, scope *Scope, depth int) (bool, error) {
	if depth > MaxDepth {
		return false, evalErr(CodeTooDeep, "condition exceeds maximum depth %d", MaxDepth)
	}
	c, ok := cond.(map[string]any)
	if !ok {
		return false, evalErr(CodeInvalidExpression, "condition must be an object")
	}
	if all, ok := c["all"].([]any); ok {
		for _, item := range all {
			r, err := evalCondition(item, scope, depth+1)
			if err != nil || !r {
				return false, err
			}
		}
		return true, nil
	}
	if anyList, ok := c["any"].([]any); ok {
		for _, item := range anyList {
			r, err := evalCondition(item, scope, depth+1)
			if err != nil {
				return false, err
			}
			if r {
				return true, nil
			}
		}
		return false, nil
	}
	if inner, ok := c["not"]; ok {
		r, err := evalCondition(inner, scope, depth+1)
		return !r, err
	}
	op, _ := c["op"].(string)
	if op == "exists" || op == "not_exists" {
		left, err := eval(c["left"], scope, depth+1, true)
		if err != nil {
			return false, err
		}
		present := !isMissing(left) && left != nil
		return present == (op == "exists"), nil
	}
	left, err := eval(c["left"], scope, depth+1, false)
	if err != nil {
		return false, err
	}
	right, err := eval(c["right"], scope, depth+1, false)
	if err != nil {
		return false, err
	}
	switch op {
	case "eq":
		return jsonEqual(left, right), nil
	case "neq":
		return !jsonEqual(left, right), nil
	case "gt", "gte", "lt", "lte":
		cmp, ok := compareOrdered(left, right)
		if !ok {
			return false, nil
		}
		switch op {
		case "gt":
			return cmp > 0, nil
		case "gte":
			return cmp >= 0, nil
		case "lt":
			return cmp < 0, nil
		default:
			return cmp <= 0, nil
		}
	case "contains":
		switch l := left.(type) {
		case string:
			r, ok := right.(string)
			return ok && strings.Contains(l, r), nil
		case []any:
			for _, item := range l {
				if jsonEqual(item, right) {
					return true, nil
				}
			}
			return false, nil
		case map[string]any:
			r, ok := right.(string)
			if !ok {
				return false, nil
			}
			_, has := l[r]
			return has, nil
		}
		return false, nil
	}
	return false, evalErr(CodeInvalidExpression, "unknown operator %q", op)
}

func compareOrdered(a, b any) (int, bool) {
	switch x := a.(type) {
	case float64:
		y, ok := b.(float64)
		if !ok {
			return 0, false
		}
		switch {
		case x < y:
			return -1, true
		case x > y:
			return 1, true
		}
		return 0, true
	case string:
		y, ok := b.(string)
		if !ok {
			return 0, false
		}
		return strings.Compare(x, y), true
	}
	return 0, false
}

// jsonEqual is deep JSON equality (decoded JSON uses float64 for every number).
func jsonEqual(a, b any) bool { return reflect.DeepEqual(a, b) }

func sortedKeys(m map[string]any) []string {
	keys := make([]string, 0, len(m))
	for k := range m {
		keys = append(keys, k)
	}
	sort.Strings(keys)
	return keys
}
