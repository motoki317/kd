import type { EdgeType, KEdge, KNode } from '../types'
import {
  byName,
  COLLAPSE_KIND,
  type CollapseMeta,
  FANOUT_MIN,
  LEAF_COL_MAX,
  LEAF_GAP_X,
  LEAF_GAP_Y,
  NODE_HEIGHT,
  NODE_WIDTH,
} from './core'
import { pillId, pillNode, splitForFold } from './collapse'

// Fills a column to LEAF_COL_MAX before the next one starts.
export function blockDims(m: number): { cols: number; rows: number; w: number; h: number } {
  const rows = Math.min(m, LEAF_COL_MAX)
  const cols = Math.ceil(m / rows)
  return {
    cols,
    rows,
    w: cols * NODE_WIDTH + (cols - 1) * LEAF_GAP_X,
    h: rows * NODE_HEIGHT + (rows - 1) * LEAF_GAP_Y,
  }
}

export interface LeafBlock {
  kind: string
  cells: Array<KNode & { collapse?: CollapseMeta; collapseGroup?: string }>
  cols: number
  rows: number
  w: number
  h: number
}

export interface Hub {
  id: string
  // All blocks have the same depth, because they are all direct children of the hub.
  blocks: LeafBlock[]
  // `type` is the relationship that the hidden leaves share with the hub.
  pills: { id: string; type: EdgeType }[]
}

function collapseHubLeaves(
  hubId: string,
  leaves: KNode[],
  edges: KEdge[],
  expanded: ReadonlySet<string>,
  prioritize?: (n: KNode) => boolean,
): { blocks: LeafBlock[]; pills: { id: string; type: EdgeType }[] } {
  const byKind = new Map<string, KNode[]>()
  for (const l of leaves) {
    if (!byKind.has(l.kind)) byKind.set(l.kind, [])
    byKind.get(l.kind)!.push(l)
  }
  const blocks: LeafBlock[] = []
  const pills: { id: string; type: EdgeType }[] = []
  // Sorted, so that the blocks keep their places when a patch arrives.
  for (const [kind, list] of [...byKind.entries()].sort(([a], [b]) => a.localeCompare(b))) {
    const key = `sib:${hubId}:${kind}`
    const isExpanded = expanded.has(key)
    const split = splitForFold(list, isExpanded, byName, prioritize)
    const cells: Array<KNode & { collapse?: CollapseMeta; collapseGroup?: string }> = [...split.visible]
    if (split.hidden.length) {
      const meta: CollapseMeta = { key, groupKind: kind, hidden: split.hidden, expanded: isExpanded }
      const id = pillId(key)
      cells.splice(split.pillIndex, 0, { ...pillNode(key, split.hidden.length), collapse: meta })
      // Only while collapsed. When expanded, the siblings have their own edges.
      if (!isExpanded) {
        const hid = new Set(split.hidden.map((h) => h.id))
        const e = edges.find((x) => (x.from === hubId && hid.has(x.to)) || (x.to === hubId && hid.has(x.from)))
        pills.push({ id, type: e ? e.type : 'ownerReference' })
      }
    }
    // Only a folded kind gets a frame.
    const frameKey = split.hidden.length ? key : undefined
    const tagged = frameKey ? cells.map((c) => ({ ...c, collapseGroup: frameKey })) : cells
    blocks.push({ kind, cells: tagged, ...blockDims(tagged.length) })
  }
  return { blocks, pills }
}

export function findHubs(nodes: KNode[], edges: KEdge[], expanded: ReadonlySet<string>, prioritize?: (n: KNode) => boolean): { hubs: Hub[]; wrapped: Set<string> } {
  const byId = new Map(nodes.map((n) => [n.id, n]))
  const outdeg = new Map<string, number>()
  for (const e of edges) outdeg.set(e.from, (outdeg.get(e.from) ?? 0) + 1)

  // A leaf has no children but can have several parents: an Argo CD Application has an
  // ApplicationSet and an AppProject. Exactly one parent wraps it, and an ownerReference wins over
  // a looser reference.
  const ownerPrio = (e: KEdge) => (e.type === 'ownerReference' ? 0 : 1)
  const parentsOf = new Map<string, KEdge[]>()
  for (const e of edges) {
    const leaf = byId.get(e.to)
    if (!leaf || leaf.kind === COLLAPSE_KIND) continue
    // foldSiblingSubtrees already folded this leaf. A second fold would add another pill with the
    // same key.
    if ((leaf as { collapseGroup?: string }).collapseGroup) continue
    if ((outdeg.get(e.to) ?? 0) !== 0) continue
    const list = parentsOf.get(e.to)
    if (list) list.push(e)
    else parentsOf.set(e.to, [e])
  }
  const childrenOf = new Map<string, KNode[]>()
  for (const [leafId, parentEdges] of parentsOf) {
    const primary = parentEdges.reduce((best, e) =>
      ownerPrio(e) < ownerPrio(best) || (ownerPrio(e) === ownerPrio(best) && e.from < best.from) ? e : best,
    )
    const list = childrenOf.get(primary.from) ?? []
    list.push(byId.get(leafId)!)
    childrenOf.set(primary.from, list)
  }

  const hubs: Hub[] = []
  const wrapped = new Set<string>()
  for (const id of childrenOf.keys()) {
    const children = childrenOf.get(id) ?? []
    // Only children are wrapped. The many parents of a shared Secret stay in their own column,
    // because framing a part of them was confusing.
    if (children.length < FANOUT_MIN) continue
    const leaves = [...children].sort(byName)
    const collapsed = collapseHubLeaves(id, leaves, edges, expanded, prioritize)
    hubs.push({
      id,
      blocks: collapsed.blocks,
      pills: collapsed.pills,
    })
    // Includes the hidden leaves, so that nothing else places them.
    for (const l of leaves) wrapped.add(l.id)
  }
  return { hubs, wrapped }
}
