package workflow

import "sort"

// GraphEdge is a directed dependency between two node ids.
type GraphEdge struct{ Source, Target string }

// TopologicalSort is Kahn's algorithm with an ordered ready set, so ties are broken by node id
// (byte order, identical to the TypeScript implementation). O((V+E) log V). Returns nil for
// cyclic graphs.
func TopologicalSort(nodeIDs []string, edges []GraphEdge) []string {
	indegree := make(map[string]int, len(nodeIDs))
	outgoing := make(map[string][]string, len(nodeIDs))
	for _, id := range nodeIDs {
		indegree[id] = 0
	}
	for _, e := range edges {
		outgoing[e.Source] = append(outgoing[e.Source], e.Target)
		indegree[e.Target]++
	}
	var ready []string
	for _, id := range nodeIDs {
		if indegree[id] == 0 {
			ready = append(ready, id)
		}
	}
	sort.Strings(ready)
	order := make([]string, 0, len(nodeIDs))
	for len(ready) > 0 {
		id := ready[0]
		ready = ready[1:]
		order = append(order, id)
		for _, t := range outgoing[id] {
			indegree[t]--
			if indegree[t] == 0 {
				i := sort.SearchStrings(ready, t)
				ready = append(ready, "")
				copy(ready[i+1:], ready[i:])
				ready[i] = t
			}
		}
	}
	if len(order) != len(nodeIDs) {
		return nil
	}
	return order
}

// Ancestors returns transitive predecessors per node; order must be a topological order.
func Ancestors(order []string, edges []GraphEdge) map[string]map[string]bool {
	incoming := map[string][]string{}
	for _, e := range edges {
		incoming[e.Target] = append(incoming[e.Target], e.Source)
	}
	out := make(map[string]map[string]bool, len(order))
	for _, id := range order {
		set := map[string]bool{}
		for _, p := range incoming[id] {
			set[p] = true
			for a := range out[p] {
				set[a] = true
			}
		}
		out[id] = set
	}
	return out
}

// ReachableFrom returns nodes reachable from start (inclusive).
func ReachableFrom(start string, edges []GraphEdge) map[string]bool {
	out := map[string][]string{}
	for _, e := range edges {
		out[e.Source] = append(out[e.Source], e.Target)
	}
	seen := map[string]bool{start: true}
	stack := []string{start}
	for len(stack) > 0 {
		id := stack[len(stack)-1]
		stack = stack[:len(stack)-1]
		for _, t := range out[id] {
			if !seen[t] {
				seen[t] = true
				stack = append(stack, t)
			}
		}
	}
	return seen
}

// DefinitionAncestors computes ancestors for a validated definition.
func DefinitionAncestors(d *Definition) map[string]map[string]bool {
	ids := make([]string, len(d.Nodes))
	for i, n := range d.Nodes {
		ids[i] = n.ID
	}
	edges := make([]GraphEdge, len(d.Edges))
	for i, e := range d.Edges {
		edges[i] = GraphEdge{e.Source, e.Target}
	}
	order := TopologicalSort(ids, edges)
	if order == nil {
		return map[string]map[string]bool{}
	}
	return Ancestors(order, edges)
}
