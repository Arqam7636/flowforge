package expr

import "testing"

func BenchmarkEvaluate(b *testing.B) {
	scope := &Scope{
		Trigger: map[string]any{"body": map[string]any{"id": 42.0, "name": "Ada", "price": 10.0, "items": []any{map[string]any{"sku": "a"}}}},
		Nodes:   map[string]any{"fetch": map[string]any{"status": 200.0, "body": map[string]any{"email": "ada@example.com"}}}, // node id → output
		Vars:    map[string]any{"rate": 1.2},
	}
	cases := map[string]any{
		"template":  "id={{ $trigger.body.id }} email={{ $nodes.fetch.output.body.email }}",
		"typed-ref": "{{ $trigger.body.items[0][\"sku\"] }}",
		"transform": map[string]any{
			"total": map[string]any{"$round": []any{map[string]any{"$mul": []any{"{{ $trigger.body.price }}", "{{ $vars.rate }}"}}, 2.0}},
			"name":  map[string]any{"$upper": "{{ $trigger.body.name }}"},
			"email": map[string]any{"$coalesce": []any{"{{ $nodes.fetch.output.body.missing }}", "{{ $nodes.fetch.output.body.email }}"}},
		},
	}
	for name, expression := range cases {
		b.Run(name, func(b *testing.B) {
			b.ReportAllocs()
			for b.Loop() {
				if _, err := Evaluate(expression, scope); err != nil {
					b.Fatal(err)
				}
			}
		})
	}
}
