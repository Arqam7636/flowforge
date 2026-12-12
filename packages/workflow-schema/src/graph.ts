/**
 * Deterministic graph utilities. Node ids are compared with plain code-unit ordering so the Go
 * implementation (sort.Strings) produces identical orders.
 */
export interface GraphEdge {
  source: string;
  target: string;
}

const compare = (a: string, b: string) => (a < b ? -1 : a > b ? 1 : 0);

/**
 * Kahn's algorithm with a sorted ready set. Returns the topological order, or null when the graph
 * has a cycle. O((V + E) log V) because the ready set is kept ordered.
 */
export function topologicalSort(
  nodeIds: readonly string[],
  edges: readonly GraphEdge[],
): string[] | null {
  const indegree = new Map(nodeIds.map((id) => [id, 0]));
  const outgoing = new Map<string, string[]>(nodeIds.map((id) => [id, []]));
  for (const e of edges) {
    outgoing.get(e.source)?.push(e.target);
    indegree.set(e.target, (indegree.get(e.target) ?? 0) + 1);
  }
  const ready = nodeIds.filter((id) => indegree.get(id) === 0).sort(compare);
  const order: string[] = [];
  while (ready.length > 0) {
    const id = ready.shift()!;
    order.push(id);
    for (const t of outgoing.get(id) ?? []) {
      const d = (indegree.get(t) ?? 0) - 1;
      indegree.set(t, d);
      if (d === 0) {
        // Binary insertion keeps `ready` sorted.
        let lo = 0;
        let hi = ready.length;
        while (lo < hi) {
          const mid = (lo + hi) >> 1;
          if (compare(ready[mid]!, t) < 0) lo = mid + 1;
          else hi = mid;
        }
        ready.splice(lo, 0, t);
      }
    }
  }
  return order.length === nodeIds.length ? order : null;
}

/** Returns the set of transitive predecessors of every node. Requires an acyclic graph. */
export function computeAncestors(
  order: readonly string[],
  edges: readonly GraphEdge[],
): Map<string, Set<string>> {
  const incoming = new Map<string, string[]>();
  for (const e of edges) {
    const list = incoming.get(e.target) ?? [];
    list.push(e.source);
    incoming.set(e.target, list);
  }
  const ancestors = new Map<string, Set<string>>();
  for (const id of order) {
    const set = new Set<string>();
    for (const p of incoming.get(id) ?? []) {
      set.add(p);
      for (const a of ancestors.get(p) ?? []) set.add(a);
    }
    ancestors.set(id, set);
  }
  return ancestors;
}

/** Nodes reachable from `start` (inclusive) following edges forward. */
export function reachableFrom(start: string, edges: readonly GraphEdge[]): Set<string> {
  const out = new Map<string, string[]>();
  for (const e of edges) {
    const list = out.get(e.source) ?? [];
    list.push(e.target);
    out.set(e.source, list);
  }
  const seen = new Set<string>([start]);
  const stack = [start];
  while (stack.length > 0) {
    const id = stack.pop()!;
    for (const t of out.get(id) ?? []) {
      if (!seen.has(t)) {
        seen.add(t);
        stack.push(t);
      }
    }
  }
  return seen;
}
