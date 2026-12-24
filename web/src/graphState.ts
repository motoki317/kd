import type { KEdge, KGraph, KNode, Patch } from './types'

export interface GraphState {
  nodes: Record<string, KNode>
  edges: KEdge[]
}

export const emptyState = (): GraphState => ({ nodes: {}, edges: [] })

export const edgeKey = (e: KEdge): string => [e.from, e.to, e.type].join('|')

// Walks edges in both directions. Pass the displayed edges, so that a hidden relationship adds no
// nodes.
export function spotlightSubtree(id: string, edges: KEdge[]): { nodes: Set<string>; edges: Set<string> } {
  const nodes = new Set<string>([id])
  const seen = new Set<string>()
  const queue = [id]
  while (queue.length > 0) {
    const cur = queue.shift()!
    for (const e of edges) {
      const k = edgeKey(e)
      if (seen.has(k)) continue
      if (e.from === cur || e.to === cur) {
        seen.add(k)
        const next = e.from === cur ? e.to : e.from
        if (!nodes.has(next)) {
          nodes.add(next)
          queue.push(next)
        }
      }
    }
  }
  return { nodes, edges: seen }
}

// Only the direct relations of `id`, in both directions.
export function spotlightNeighbors(id: string, edges: KEdge[]): { nodes: Set<string>; edges: Set<string> } {
  const nodes = new Set<string>([id])
  const seen = new Set<string>()
  for (const e of edges) {
    if (e.from === id || e.to === id) {
      seen.add(edgeKey(e))
      nodes.add(e.from === id ? e.to : e.from)
    }
  }
  return { nodes, edges: seen }
}

export function fromSnapshot(g: KGraph): GraphState {
  const nodes: Record<string, KNode> = {}
  // Accept `null` lists: a throw here stops the stream without a visible error.
  for (const n of g.nodes ?? []) nodes[n.id] = n
  return { nodes, edges: [...(g.edges ?? [])] }
}

export function applyPatch(state: GraphState, p: Patch): GraphState {
  const nodes = { ...state.nodes }
  for (const n of p.upsertNodes ?? []) nodes[n.id] = n
  for (const id of p.removeNodeIds ?? []) delete nodes[id]

  const removed = new Set((p.removeEdges ?? []).map(edgeKey))
  const edges = state.edges.filter((e) => !removed.has(edgeKey(e)))
  const present = new Set(edges.map(edgeKey))
  for (const e of p.upsertEdges ?? []) {
    const k = edgeKey(e)
    if (!present.has(k)) {
      edges.push(e)
      present.add(k)
    }
  }
  return { nodes, edges }
}
