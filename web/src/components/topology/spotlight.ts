import { createMemo } from 'solid-js'
import { edgeKey, spotlightNeighbors, spotlightSubtree } from '../../graphState'
import type { GroupBy } from '../../types'
import { isNodeFaded } from '../../fade'
import { orderedForNav } from '../../nav'
import { nodeMatches } from '../../search'
import type { PositionedNode } from '../../layout'
import type { Health, KEdge, KNode } from '../../types'

export function createSpotlight(src: {
  // Includes folded nodes and hidden orphans.
  nodes: () => KNode[]
  // nodes() without the hidden orphans.
  visibleNodes: () => KNode[]
  // Only the edges of the active relationship chips.
  displayEdges: () => KEdge[]
  layoutNodes: () => PositionedNode[]
  selectedId: () => string | null
  query: () => string
  kindFilter: () => Set<string> | null | undefined
  healthFilter: () => Health | null | undefined
  hoverId: () => string | null
  groupBy: () => GroupBy | undefined
}) {
  // undefined means the relationship view.
  const relGrouping = () => {
    const g = src.groupBy()
    return g !== 'kind' && g !== 'nodes'
  }
  const subjectId = () => src.selectedId() || (relGrouping() ? src.hoverId() : null)
  // The relationship view lights only direct neighbors, because a whole tree is too much on a dense
  // graph. The Nodes view lights the whole component, because sibling Pods connect only through their owner.
  const related = createMemo(() => {
    const gb = src.groupBy()
    if (gb === 'kind') return null
    const id = subjectId()
    if (!id) return null
    // A deleted resource has no card, and a spotlight without a subject would fade everything.
    if (!src.nodes().some((n) => n.id === id)) return null
    return gb === 'nodes'
      ? spotlightSubtree(id, src.displayEdges())
      : spotlightNeighbors(id, src.displayEdges())
  })

  const matches = createMemo(() => {
    const q = src.query().trim()
    if (!q) return null
    // Not activeKinds(): it is declared later, and this memo runs immediately.
    const kf = src.kindFilter()
    const kindOk = (kind: string) => !kf || kf.size === 0 || kf.has(kind)
    const hf = src.healthFilter()
    const m = new Set<string>()
    // Folded nodes count, because Enter expands their fold. Hidden orphans cannot be reached.
    for (const n of src.visibleNodes()) {
      if (kindOk(n.kind) && (!hf || n.health === hf) && nodeMatches(n, q)) m.add(n.id)
    }
    return m
  })
  const matchOrdered = createMemo(() => {
    const m = matches()
    if (!m || m.size === 0) return []
    return orderedForNav(src.nodes().filter((n) => m.has(n.id)))
  })
  // 1-based, or 0 when the selection is not a match.
  const matchPos = createMemo(() => {
    const ordered = matchOrdered()
    if (ordered.length === 0) return 0
    const idx = ordered.findIndex((n) => n.id === src.selectedId())
    return idx < 0 ? 0 : idx + 1
  })

  const activeKinds = createMemo(() => {
    const s = src.kindFilter()
    return s && s.size > 0 ? s : null
  })
  const nodeKindOk = (kind: string) => {
    const a = activeKinds()
    return !a || a.has(kind)
  }

  const nodeFaded = (n: { id: string; health: string; kind: string }) =>
    isNodeFaded(n, {
      selectedId: src.selectedId(),
      kindOk: nodeKindOk,
      matchIds: matches(),
      healthFilter: src.healthFilter(),
      relatedIds: related()?.nodes ?? null,
    })

  const nodeById = createMemo(() => {
    const m = new Map<string, PositionedNode>()
    for (const n of src.layoutNodes()) m.set(n.id, n)
    return m
  })
  const edgeFaded = (e: KEdge) => {
    const m = matches()
    if (m) return !(m.has(e.from) && m.has(e.to))
    if (src.healthFilter()) return true
    if (activeKinds()) {
      const a = nodeById().get(e.from)
      const b = nodeById().get(e.to)
      return !(a && b && nodeKindOk(a.kind) && nodeKindOk(b.kind))
    }
    const r = related()
    return r ? !r.edges.has(edgeKey(e)) : false
  }
  const edgeAdjacent = (e: KEdge) => {
    if (matches() || src.healthFilter() || activeKinds()) return false
    const id = subjectId()
    return !!id && (e.from === id || e.to === id)
  }
  // selectedId, not subjectId: a hover must not speed up the flow animation.
  const edgeFlowLit = (e: KEdge) => {
    if (matches() || src.healthFilter() || activeKinds()) return false
    const id = src.selectedId()
    return !!id && (e.from === id || e.to === id)
  }

  return { related, matches, matchOrdered, matchPos, activeKinds, nodeFaded, nodeById, edgeFaded, edgeAdjacent, edgeFlowLit }
}
