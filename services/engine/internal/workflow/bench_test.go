package workflow

import (
	"encoding/json"
	"fmt"
	"testing"
)

// benchmarkDefinition builds a valid fan-out/fan-in graph: trigger → n parallel HTTP nodes →
// merge → n-1 chained transforms that reference ancestors, i.e. close to the default limits.
func benchmarkDefinition(n int) any {
	nodes := []map[string]any{{"id": "trigger", "type": "manual_trigger", "typeVersion": 1, "config": map[string]any{}}}
	edges := []map[string]any{}
	edge := func(id, s, t string) {
		edges = append(edges, map[string]any{"id": id, "source": s, "target": t, "sourceHandle": "out", "targetHandle": "in"})
	}
	for i := 0; i < n; i++ {
		id := fmt.Sprintf("call_%d", i)
		nodes = append(nodes, map[string]any{"id": id, "type": "http_request", "typeVersion": 1,
			"config": map[string]any{"method": "GET", "url": fmt.Sprintf("http://fixtures:8085/customers/{{ $trigger.body.id }}?n=%d", i)}})
		edge("in_"+id, "trigger", id)
		edge("out_"+id, id, "join")
	}
	nodes = append(nodes, map[string]any{"id": "join", "type": "merge", "typeVersion": 1, "config": map[string]any{}})
	prev := "join"
	for i := 0; i < n-1; i++ {
		id := fmt.Sprintf("shape_%d", i)
		nodes = append(nodes, map[string]any{"id": id, "type": "transform", "typeVersion": 1,
			"config": map[string]any{"output": map[string]any{"v": "{{ $nodes.call_0.output.body.email ?? \"x\" }}"}}})
		edge("c_"+id, prev, id)
		prev = id
	}
	b, _ := json.Marshal(map[string]any{"schemaVersion": 1, "nodes": nodes, "edges": edges})
	var doc any
	_ = json.Unmarshal(b, &doc)
	return doc
}

func BenchmarkValidate(b *testing.B) {
	for _, n := range []int{5, 25, 49} {
		doc := benchmarkDefinition(n)
		if res := Validate(doc, Limits{MaxNodes: 200, MaxEdges: 400}); !res.Valid {
			b.Fatalf("benchmark definition invalid: %+v", res.Errors)
		}
		b.Run(fmt.Sprintf("nodes=%d", 2*n+1), func(b *testing.B) {
			b.ReportAllocs()
			for b.Loop() {
				Validate(doc, Limits{MaxNodes: 200, MaxEdges: 400})
			}
		})
	}
}
