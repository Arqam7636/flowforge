package expr

import (
	"encoding/json"
	"errors"
	"reflect"
	"testing"

	"flowforge/services/engine/internal/testfixtures"
)

func TestParseFixtures(t *testing.T) {
	var cases []struct {
		Expression string   `json:"expression"`
		Valid      bool     `json:"valid"`
		References []string `json:"references"`
	}
	testfixtures.Load(t, "expressions/parse.json", &cases)
	for _, c := range cases {
		t.Run(c.Expression, func(t *testing.T) {
			a := Analyze(c.Expression, "")
			if got := len(a.Issues) == 0; got != c.Valid {
				t.Fatalf("valid=%v, want %v (issues %v)", got, c.Valid, a.Issues)
			}
			if !c.Valid {
				return
			}
			refs := []string{}
			for _, r := range a.Refs {
				refs = append(refs, r.Ref.Text)
			}
			if !reflect.DeepEqual(refs, c.References) {
				t.Fatalf("refs=%v, want %v", refs, c.References)
			}
		})
	}
}

type fixtureContext struct {
	Trigger any            `json:"trigger"`
	Nodes   map[string]any `json:"nodes"`
	Vars    map[string]any `json:"vars"`
}

func (c fixtureContext) scope() *Scope {
	nodes := map[string]any{}
	for id, n := range c.Nodes {
		nodes[id] = n.(map[string]any)["output"]
	}
	return &Scope{Trigger: c.Trigger, Nodes: nodes, Vars: c.Vars}
}

func TestEvaluateFixtures(t *testing.T) {
	var f struct {
		Context fixtureContext `json:"context"`
		Cases   []struct {
			Description   string `json:"description"`
			Expression    any    `json:"expression"`
			Expected      any    `json:"expected"`
			ExpectedError string `json:"expectedError"`
		} `json:"cases"`
	}
	testfixtures.Load(t, "expressions/evaluate.json", &f)
	scope := f.Context.scope()
	for _, c := range f.Cases {
		t.Run(c.Description, func(t *testing.T) {
			got, err := Evaluate(c.Expression, scope)
			if c.ExpectedError != "" {
				var ee *EvalError
				if !errors.As(err, &ee) || ee.Code != c.ExpectedError {
					t.Fatalf("err=%v, want code %s", err, c.ExpectedError)
				}
				return
			}
			if err != nil {
				t.Fatalf("unexpected error: %v", err)
			}
			if !reflect.DeepEqual(got, c.Expected) {
				gb, _ := json.Marshal(got)
				eb, _ := json.Marshal(c.Expected)
				t.Fatalf("got %s, want %s", gb, eb)
			}
		})
	}
}

func TestConditionFixtures(t *testing.T) {
	var f struct {
		Context fixtureContext `json:"context"`
		Cases   []struct {
			Condition     any    `json:"condition"`
			Expected      bool   `json:"expected"`
			ExpectedError string `json:"expectedError"`
		} `json:"cases"`
	}
	testfixtures.Load(t, "expressions/conditions.json", &f)
	scope := f.Context.scope()
	for i, c := range f.Cases {
		cb, _ := json.Marshal(c.Condition)
		t.Run(string(cb), func(t *testing.T) {
			got, err := EvaluateCondition(c.Condition, scope)
			if c.ExpectedError != "" {
				var ee *EvalError
				if !errors.As(err, &ee) || ee.Code != c.ExpectedError {
					t.Fatalf("case %d: err=%v, want %s", i, err, c.ExpectedError)
				}
				return
			}
			if err != nil || got != c.Expected {
				t.Fatalf("case %d: got %v err %v, want %v", i, got, err, c.Expected)
			}
		})
	}
}

func TestCheckSizeAndDepth(t *testing.T) {
	if _, err := CheckSize(map[string]any{"a": "0123456789"}, 10); err == nil {
		t.Fatal("expected size error")
	}
	if b, err := CheckSize([]any{1.0}, 10); err != nil || string(b) != "[1]" {
		t.Fatalf("got %s %v", b, err)
	}
	var deep any = 1.0
	for i := 0; i < 20; i++ {
		deep = []any{deep}
	}
	var ee *EvalError
	if _, err := Evaluate(deep, &Scope{}); !errors.As(err, &ee) || ee.Code != CodeTooDeep {
		t.Fatalf("expected too-deep, got %v", err)
	}
}

func TestEvaluateStringInterpolationKeepsHTML(t *testing.T) {
	s, err := EvaluateString("{{ $trigger.x }}!", &Scope{Trigger: map[string]any{"x": map[string]any{"h": "<b>&"}}})
	if err != nil || s != `{"h":"<b>&"}!` {
		t.Fatalf("got %q %v", s, err)
	}
}

func FuzzParseTemplate(f *testing.F) {
	for _, s := range []string{"{{ $trigger.body.x }}", "a {{ $nodes.n.output[0][\"k\"] ?? {\"a\":[1]} }} b", "{{", "}}", "{{ $vars.x ?? \"}}\" }}"} {
		f.Add(s)
	}
	f.Fuzz(func(t *testing.T, s string) {
		parts, err := ParseTemplate(s)
		if err != nil {
			var se *SyntaxError
			if !errors.As(err, &se) {
				t.Fatalf("non-syntax error %T", err)
			}
			return
		}
		// Placeholders must reference a known root and respect the path bound.
		for _, p := range parts {
			if p.Placeholder == nil {
				continue
			}
			r := p.Placeholder.Ref
			if r.Root != RootTrigger && r.Root != RootNodes && r.Root != RootVars {
				t.Fatalf("bad root %q", r.Root)
			}
			if len(r.Path) > MaxPathSegments {
				t.Fatalf("path too long")
			}
		}
		// Evaluation over arbitrary templates must never panic.
		_, _ = Evaluate(s, &Scope{Trigger: map[string]any{}})
	})
}
