import type { EdgeType, KEdge, KNode } from '../types'
import { byName, COLLAPSE_KIND, type CollapseMeta, type Layout } from './core'

// Keep the head and tail of the order that the expanded view uses, so expanding only fills the gap
// and moves no card. At least COLLAPSE_MIN_HIDDEN cards must hide, because a "+1" pill takes the
// place of a card.
const COLLAPSE_HEAD = 1
const COLLAPSE_TAIL = 2
export const COLLAPSE_VISIBLE = COLLAPSE_HEAD + COLLAPSE_TAIL
const COLLAPSE_MIN_HIDDEN = 2

// `pillIndex` is the pill's place in `visible`: between head and tail when collapsed, at the end
// when expanded.
export function splitForFold(
  nodes: KNode[],
  expanded: boolean,
  cmp: (a: KNode, b: KNode) => number = byName,
  prioritize?: (n: KNode) => boolean,
): { visible: KNode[]; hidden: KNode[]; pillIndex: number } {
  const sorted = [...nodes].sort(cmp)
  if (sorted.length < COLLAPSE_VISIBLE + COLLAPSE_MIN_HIDDEN) {
    return { visible: sorted, hidden: [], pillIndex: sorted.length }
  }
  // Show the cards that match the active filter first. Otherwise the pill hides them behind healthy
  // ones.
  if (prioritize) {
    const matchSet = new Set(sorted.filter(prioritize).map((n) => n.id))
    if (matchSet.size > 0 && matchSet.size < sorted.length) {
      const ordered = [...sorted.filter((n) => matchSet.has(n.id)), ...sorted.filter((n) => !matchSet.has(n.id))]
      const hidden = ordered.slice(COLLAPSE_VISIBLE)
      if (expanded) return { visible: ordered, hidden, pillIndex: ordered.length }
      return { visible: ordered.slice(0, COLLAPSE_VISIBLE), hidden, pillIndex: COLLAPSE_VISIBLE }
    }
  }
  const hidden = sorted.slice(COLLAPSE_HEAD, sorted.length - COLLAPSE_TAIL)
  if (expanded) return { visible: sorted, hidden, pillIndex: sorted.length }
  const visible = [...sorted.slice(0, COLLAPSE_HEAD), ...sorted.slice(sorted.length - COLLAPSE_TAIL)]
  return { visible, hidden, pillIndex: COLLAPSE_HEAD }
}

// Folds same-kind siblings when at least one of them owns a subtree, such as many Argo Workflows
// under one WorkflowTemplate. findHubs folds groups that contain only leaves. This runs before the
// layout, which then treats a pill as one more child. A hidden sibling takes the subtree that only
// it uses.
export function foldSiblingSubtrees(
  nodes: KNode[],
  edges: KEdge[],
  expanded: ReadonlySet<string>,
  prioritize?: (n: KNode) => boolean,
  hiddenParents: ReadonlySet<string> = new Set(),
): { nodes: KNode[]; edges: KEdge[] } {
  const byId = new Map(nodes.map((n) => [n.id, n]))
  const childEdgesOf = new Map<string, KEdge[]>()
  const isParent = new Set<string>()
  for (const e of edges) {
    if (!byId.has(e.from) || !byId.has(e.to)) continue
    const list = childEdgesOf.get(e.from)
    if (list) list.push(e)
    else childEdgesOf.set(e.from, [e])
    isParent.add(e.from)
  }
  const reach = (roots: Iterable<string>, blocked: ReadonlySet<string> = new Set()): Set<string> => {
    const seen = new Set(roots)
    for (const id of seen) for (const e of childEdgesOf.get(id) ?? []) if (!blocked.has(e.to)) seen.add(e.to)
    return seen
  }

  const removed = new Set<string>()
  // Visible sibling id → collapse key, so that connGroups frames the siblings with their pill.
  const framed = new Map<string, string>()
  // At most one pill covers a node. A Karpenter NodeClaim has two parents, and with a pill for each,
  // expanding one would leave the cards hidden by the other.
  const claimed = new Set<string>()
  const pills: Array<KNode & { _collapse: CollapseMeta; _pillSlot: number; collapseGroup: string }> = []
  const pillEdges: KEdge[] = []
  for (const [parentId, childEdges] of childEdgesOf) {
    if (removed.has(parentId) || hiddenParents.has(parentId)) continue
    const byKind = new Map<string, { node: KNode; type: EdgeType }[]>()
    for (const e of childEdges) {
      const child = byId.get(e.to)!
      const g = byKind.get(child.kind)
      if (g) g.push({ node: child, type: e.type })
      else byKind.set(child.kind, [{ node: child, type: e.type }])
    }
    for (const [kind, children] of byKind) {
      if (kind === COLLAPSE_KIND) continue
      const group = children.filter((g) => !claimed.has(g.node.id))
      if (!group.some((g) => isParent.has(g.node.id))) continue
      const key = `sib:${parentId}:${kind}`
      const isExpanded = expanded.has(key)
      const { visible, hidden, pillIndex } = splitForFold(group.map((g) => g.node), isExpanded, byName, prioritize)
      if (hidden.length < COLLAPSE_MIN_HIDDEN) continue
      for (const g of group) claimed.add(g.node.id)

      // The hidden siblings' subtrees fold with them, except what a card that stays can still reach
      // (a ConfigMap that every replica mounts).
      const hiddenIds = new Set(hidden.map((n) => n.id))
      const below = reach(hiddenIds)
      const anchored = new Set([parentId, ...visible.map((n) => n.id)])
      const staying = nodes.map((n) => n.id).filter((id) => !removed.has(id) && !hiddenIds.has(id) && (!below.has(id) || anchored.has(id)))
      const stillUsed = reach(staying, new Set([...hiddenIds, ...removed]))
      const descendants = nodes.filter((n) => below.has(n.id) && !hiddenIds.has(n.id) && !removed.has(n.id) && !stillUsed.has(n.id))
      pills.push({
        ...pillNode(key, hidden.length),
        _collapse: { key, groupKind: kind, hidden, expanded: isExpanded, hiddenDescendants: descendants },
        _pillSlot: pillIndex,
        collapseGroup: key,
      })
      pillEdges.push({ from: parentId, to: pillId(key), type: group[0].type })
      for (const n of visible) framed.set(n.id, key)
      if (!isExpanded) {
        for (const n of hidden) removed.add(n.id)
        for (const n of descendants) removed.add(n.id)
      }
    }
  }
  if (pills.length === 0) return { nodes, edges }
  // Edges come in no depth order, so a later fold can hide the parent of an earlier one. Start over
  // without that parent: its pill would float alone, and its claim could keep a visible parent from
  // folding.
  const nested = pillEdges.map((e) => e.from).filter((id) => removed.has(id))
  if (nested.length) return foldSiblingSubtrees(nodes, edges, expanded, prioritize, new Set([...hiddenParents, ...nested]))

  const keptNodes = nodes
    .filter((n) => !removed.has(n.id))
    .map((n) => (framed.has(n.id) ? ({ ...n, collapseGroup: framed.get(n.id) } as KNode) : n))
  const keptEdges = edges.filter((e) => !removed.has(e.from) && !removed.has(e.to))
  return { nodes: [...keptNodes, ...pills], edges: [...keptEdges, ...pillEdges] }
}

// The pill and the edge that leads to it must use the same id.
export function pillId(key: string): string {
  return `${COLLAPSE_KIND}:${key}`
}

export function pillNode(key: string, hiddenCount: number): KNode {
  return { id: pillId(key), kind: COLLAPSE_KIND, name: `+${hiddenCount} more`, health: 'Healthy' }
}

export function pillCell(meta: CollapseMeta): KNode & { _collapse: CollapseMeta } {
  return { ...pillNode(meta.key, meta.hidden.length), _collapse: meta }
}

export function connGroups(layout: Layout): { key: string; expanded: boolean; x: number; y: number; width: number; height: number }[] {
  const groups = new Map<string, { minX: number; minY: number; maxX: number; maxY: number; expanded: boolean }>()
  for (const n of layout.nodes) {
    const key = n.collapseGroup
    if (!key) continue
    const left = n.x - n.width / 2
    const right = n.x + n.width / 2
    const top = n.y - n.height / 2
    const bottom = n.y + n.height / 2
    const cur = groups.get(key)
    if (!cur) groups.set(key, { minX: left, minY: top, maxX: right, maxY: bottom, expanded: !!n.collapse?.expanded })
    else {
      cur.minX = Math.min(cur.minX, left)
      cur.minY = Math.min(cur.minY, top)
      cur.maxX = Math.max(cur.maxX, right)
      cur.maxY = Math.max(cur.maxY, bottom)
      if (n.collapse?.expanded) cur.expanded = true
    }
  }
  const PAD = 8
  return [...groups.entries()]
    .sort(([a], [b]) => a.localeCompare(b))
    .map(([key, r]) => ({
      key,
      expanded: r.expanded,
      x: r.minX - PAD,
      y: r.minY - PAD,
      width: r.maxX - r.minX + PAD * 2,
      height: r.maxY - r.minY + PAD * 2,
    }))
}
