// Lays out each connected component alone and stacks them in one column, so that a tree can be
// found by its vertical position. Do not pack trees side by side: docs/frontend-internals.md,
// "Deliberate behavior".

import dagre from '@dagrejs/dagre'
import type { KEdge, KNode } from '../types'
import {
  BLOCK_GAP,
  type Box,
  byName,
  COL_V_GAP,
  COLLAPSE_KIND,
  type CollapseMeta,
  COLUMN_GAP,
  COMPONENT_GAP,
  type Component,
  EDGE_STUB,
  FANOUT_MIN,
  type Layout,
  LEAF_GAP_X,
  LEAF_GAP_Y,
  NODE_HEIGHT,
  NODE_WIDTH,
  type Point,
  type PositionedEdge,
  type PositionedNode,
} from './core'
import { foldSiblingSubtrees, pillNode, splitForFold } from './collapse'
import { blockDims, findHubs, type Hub, type LeafBlock } from './hubs'
import { type KindGroup, kindGroups, layoutGraphByKind } from './kind'

function placeSkeletonNode(n: KNode, cx: number, cy: number): PositionedNode {
  const { _collapse, _pillSlot, ...rest } = n as KNode & { _collapse?: CollapseMeta; _pillSlot?: number }
  return { ...rest, x: cx, y: cy, width: NODE_WIDTH, height: NODE_HEIGHT, ...(_collapse ? { collapse: _collapse } : {}) }
}

// Folds the unconnected nodes of one kind into a framed block, as hub leaves are.
function orphanBlock(kind: string, list: KNode[], expanded: ReadonlySet<string>, prioritize?: (n: KNode) => boolean): Component {
  const key = `orphan:${kind}`
  const isExpanded = expanded.has(key)
  const split = splitForFold(list, isExpanded, byName, prioritize)
  const cells: Array<KNode & { collapse?: CollapseMeta; collapseGroup?: string }> = [...split.visible]
  if (split.hidden.length) {
    const meta: CollapseMeta = { key, groupKind: kind, hidden: split.hidden, expanded: isExpanded }
    cells.splice(split.pillIndex, 0, { ...pillNode(key, split.hidden.length), collapse: meta })
  }
  const tagged = cells.map((c) => ({ ...c, collapseGroup: key }))
  const dims = blockDims(tagged.length)
  const nodes: PositionedNode[] = []
  placeBlockCells({ kind, cells: tagged, ...dims }, 0, 0, nodes)
  return { nodes, edges: [], width: dims.w, height: dims.h }
}

// `prioritize` must reach every fold, or triage hides a matching card behind a "+N more" pill.
export function layoutGraph(nodes: KNode[], edges: KEdge[], expanded: ReadonlySet<string> = new Set(), prioritize?: (n: KNode) => boolean): Layout {
  ;({ nodes, edges } = foldSiblingSubtrees(nodes, edges, expanded, prioritize))
  const present = new Set(nodes.map((n) => n.id))
  const laidEdges = edges.filter((e) => present.has(e.from) && present.has(e.to))

  // A few loose resources stay single cards.
  const touched = new Set<string>()
  for (const e of laidEdges) (touched.add(e.from), touched.add(e.to))
  const orphansByKind = new Map<string, KNode[]>()
  for (const n of nodes) {
    if (touched.has(n.id) || n.kind === COLLAPSE_KIND) continue
    const l = orphansByKind.get(n.kind)
    if (l) l.push(n)
    else orphansByKind.set(n.kind, [n])
  }
  const blocked = new Set<string>()
  const orphanComponents: Component[] = []
  for (const [kind, list] of [...orphansByKind].sort(([a], [b]) => a.localeCompare(b))) {
    if (list.length < FANOUT_MIN) continue
    orphanComponents.push(orphanBlock(kind, list, expanded, prioritize))
    for (const n of list) blocked.add(n.id)
  }

  const groups = connectedComponents(blocked.size ? nodes.filter((n) => !blocked.has(n.id)) : nodes, laidEdges)
  // Node IDs are random UIDs, so sort by the smallest kind and name to keep each tree in its row.
  groups.sort((a, b) => componentKey(a.nodes).localeCompare(componentKey(b.nodes)))
  const components = groups.map((g) => layoutComponent(g.nodes, g.edges, expanded, prioritize))

  return packComponents([...components, ...orphanComponents])
}

const ORPHAN_SECTION_GAP = 96

export interface OrphanLayout extends Layout {
  // In the coordinates of the combined layout.
  orphanGroups: KindGroup[]
}

// Puts the orphans in kind boxes below the trees. The caller decides which orphans are visible.
export function layoutGraphWithOrphans(
  connected: KNode[],
  orphans: KNode[],
  edges: KEdge[],
  expanded: ReadonlySet<string> = new Set(),
  prioritize?: (n: KNode) => boolean,
): OrphanLayout {
  const rel = layoutGraph(connected, edges, expanded, prioritize)
  if (orphans.length === 0) return { ...rel, orphanGroups: [] }
  const section = layoutGraphByKind(orphans, expanded, prioritize)
  const dy = rel.nodes.length ? rel.height + ORPHAN_SECTION_GAP : 0
  const orphanNodes = section.nodes.map((n) => ({ ...n, y: n.y + dy }))
  const orphanGroups = kindGroups({ ...section, nodes: orphanNodes })
  return {
    nodes: [...rel.nodes, ...orphanNodes],
    edges: rel.edges,
    width: Math.max(rel.width, section.width),
    height: dy + section.height,
    orphanGroups,
  }
}

function componentKey(nodes: KNode[]): string {
  let min = `${nodes[0].kind}/${nodes[0].name}`
  for (const n of nodes) {
    const k = `${n.kind}/${n.name}`
    if (k < min) min = k
  }
  return min
}

function connectedComponents(nodes: KNode[], edges: KEdge[]): { nodes: KNode[]; edges: KEdge[] }[] {
  const parent = new Map<string, string>()
  nodes.forEach((n) => parent.set(n.id, n.id))
  const find = (x: string): string => {
    let r = x
    while (parent.get(r) !== r) r = parent.get(r)!
    while (parent.get(x) !== r) {
      const next = parent.get(x)!
      parent.set(x, r)
      x = next
    }
    return r
  }
  const union = (a: string, b: string) => parent.set(find(a), find(b))
  for (const e of edges) union(e.from, e.to)

  const byRoot = new Map<string, { nodes: KNode[]; edges: KEdge[] }>()
  for (const n of nodes) {
    const r = find(n.id)
    if (!byRoot.has(r)) byRoot.set(r, { nodes: [], edges: [] })
    byRoot.get(r)!.nodes.push(n)
  }
  for (const e of edges) byRoot.get(find(e.from))!.edges.push(e)
  return [...byRoot.values()]
}

// Every edge leaves the right side of its source and enters the left side of its target, which
// keeps a dense graph readable. If the target is not clearly to the right, the edge takes a detour
// between the two rows instead of crossing a card.
function orthRoute(a: Box, b: Box): Point[] {
  const start = { x: a.x + a.width / 2, y: a.y }
  const end = { x: b.x - b.width / 2, y: b.y }
  if (Math.abs(start.y - end.y) < 0.5) return [start, end]
  if (end.x - start.x >= 2 * EDGE_STUB) {
    const midX = (start.x + end.x) / 2
    return [start, { x: midX, y: start.y }, { x: midX, y: end.y }, end]
  }
  const ox = start.x + EDGE_STUB
  const ix = end.x - EDGE_STUB
  const midY = (start.y + end.y) / 2
  return [start, { x: ox, y: start.y }, { x: ox, y: midY }, { x: ix, y: midY }, { x: ix, y: end.y }, end]
}

// Depth is the longest path from a source. The number of passes is bounded, because a graph can
// contain a cycle.
function computeRanks(nodes: KNode[], edges: KEdge[]): Map<string, number> {
  const rank = new Map(nodes.map((n) => [n.id, 0]))
  for (let pass = 0; pass < nodes.length; pass++) {
    let changed = false
    for (const e of edges) {
      const rf = rank.get(e.from)
      const rt = rank.get(e.to)
      if (rf === undefined || rt === undefined) continue
      if (rt < rf + 1) { rank.set(e.to, rf + 1); changed = true }
    }
    if (!changed) break
  }
  return rank
}

// Uses only Dagre's vertical order, which has few crossings. The depth columns define x.
function dagreSeedY(skeleton: KNode[], edges: KEdge[], wrapped: ReadonlySet<string>): Map<string, number> {
  const g = new dagre.graphlib.Graph()
  g.setGraph({ rankdir: 'LR', nodesep: 24, ranksep: COLUMN_GAP, marginx: 0, marginy: 0 })
  g.setDefaultEdgeLabel(() => ({}))
  for (const n of skeleton) g.setNode(n.id, { width: NODE_WIDTH, height: NODE_HEIGHT })
  for (const e of edges) if (!wrapped.has(e.from) && !wrapped.has(e.to)) g.setEdge(e.from, e.to)
  dagre.layout(g)
  return new Map(skeleton.map((n) => [n.id, g.node(n.id).y as number]))
}

// One card or one block of wrapped leaves in a column. `group` holds same-kind siblings of one
// parent: they are ordered by name and centered together on the mean of all their `parents`.
// `parent` is the one that defines the group (see parentOf). `name` is '' for a block. `id` is set
// only for a card.
interface ColUnit {
  rank: number
  kind: string
  group: string
  name: string
  w: number
  h: number
  seedY: number
  id?: string
  parent?: string
  parents?: string[]
  // The row of a fold's pill among the visible siblings.
  pillSlot?: number
  place: (left: number, top: number) => void
}

// Puts every node in the column of its depth. A column is as wide as its widest unit, so a wide
// block never moves a node out of its depth.
function placeColumns(nodes: KNode[], edges: KEdge[], hubs: Hub[], wrapped: Set<string>): PositionedNode[] {
  const rank = computeRanks(nodes, edges)
  const skeleton = nodes.filter((n) => !wrapped.has(n.id))
  const seedY = dagreSeedY(skeleton, edges, wrapped)
  const out: PositionedNode[] = []
  const units: ColUnit[] = []

  // An ownerReference parent defines the sibling group. Otherwise a random UID would decide whether
  // Pods group under their ReplicaSet or their Service.
  const ownerPrio = (e: KEdge) => (e.type === 'ownerReference' ? 0 : 1)
  const referrersOf = new Map<string, KEdge[]>()
  for (const e of edges) {
    if (wrapped.has(e.from) || wrapped.has(e.to)) continue
    const rf = rank.get(e.from) ?? 0
    const rt = rank.get(e.to) ?? 0
    if (rf >= rt) continue
    const list = referrersOf.get(e.to)
    if (list) list.push(e)
    else referrersOf.set(e.to, [e])
  }
  const parentOf = new Map<string, string>()
  for (const [id, refs] of referrersOf) {
    const best = refs.reduce((b, e) => {
      if (ownerPrio(e) !== ownerPrio(b)) return ownerPrio(e) < ownerPrio(b) ? e : b
      const re = rank.get(e.from) ?? 0
      const rb = rank.get(b.from) ?? 0
      if (re !== rb) return re < rb ? e : b
      return e.from < b.from ? e : b
    })
    parentOf.set(id, best.from)
  }

  for (const n of skeleton) {
    const r = rank.get(n.id) ?? 0
    const par = parentOf.get(n.id)
    const meta = n as KNode & { _collapse?: CollapseMeta; _pillSlot?: number; collapseGroup?: string }
    const isPill = n.kind === COLLAPSE_KIND && !!meta._collapse
    const groupKind = isPill ? meta._collapse!.groupKind : n.kind
    // Group by the fold when there is one. The pill's parent can differ from the parent of its
    // siblings, and the pill would then land away from them.
    const group = meta.collapseGroup ?? (par !== undefined ? `${par}|${groupKind}` : `root:${n.id}`)
    units.push({
      rank: r, kind: groupKind, group, name: n.name,
      w: NODE_WIDTH, h: NODE_HEIGHT, seedY: seedY.get(n.id) ?? 0, id: n.id, parent: par,
      parents: referrersOf.get(n.id)?.map((e) => e.from),
      pillSlot: isPill ? meta._pillSlot : undefined,
      place: (left, top) => out.push(placeSkeletonNode(n, left + NODE_WIDTH / 2, top + NODE_HEIGHT / 2)),
    })
  }
  for (const hub of hubs) {
    const hr = rank.get(hub.id) ?? 0
    const r = hr + 1
    const areaH = hub.blocks.reduce((s, b) => s + b.h, 0) + (hub.blocks.length - 1) * BLOCK_GAP
    let top = (seedY.get(hub.id) ?? 0) - areaH / 2 // only a seed; the stack is centered on the hub below
    for (const b of hub.blocks) {
      const block = b
      units.push({
        rank: r, kind: block.kind, group: `block:${hub.id}:${block.kind}`, name: '',
        w: block.w, h: block.h, seedY: top + block.h / 2, parent: hub.id, parents: [hub.id],
        place: (left, t) => placeBlockCells(block, left, t, out),
      })
      top += block.h + BLOCK_GAP
    }
  }

  const colWidth = new Map<number, number>()
  for (const u of units) colWidth.set(u.rank, Math.max(colWidth.get(u.rank) ?? NODE_WIDTH, u.w))
  const ranks = [...colWidth.keys()].sort((a, b) => a - b)
  const colLeft = new Map<number, number>()
  let cx = 0
  for (const r of ranks) { colLeft.set(r, cx); cx += colWidth.get(r)! + COLUMN_GAP }

  // Center each sibling group on its referrers' final positions, not their Dagre seeds. Walking
  // columns left to right makes shallower referrers available first.
  const placedCenter = new Map<string, number>()
  for (const r of ranks) {
    const col = units.filter((u) => u.rank === r)
    const groups = new Map<string, ColUnit[]>()
    for (const u of col) (groups.get(u.group) ?? groups.set(u.group, []).get(u.group)!).push(u)
    const blocks = [...groups.entries()].map(([key, gusRaw]) => {
      const reals = gusRaw.filter((u) => u.pillSlot === undefined).sort((a, b) => byName(a, b) || a.seedY - b.seedY)
      const pillsInGroup = gusRaw.filter((u) => u.pillSlot !== undefined).sort((a, b) => a.pillSlot! - b.pillSlot!)
      for (const p of pillsInGroup) reals.splice(Math.min(p.pillSlot!, reals.length), 0, p)
      const gus = reals
      const h = gus.reduce((s, u) => s + u.h, 0) + Math.max(0, gus.length - 1) * COL_V_GAP
      const parent = gus[0].parent
      // Count each parent once, so that a Service that selects ten Pods does not pull ten times.
      const refs = [...new Set(gus.flatMap((u) => u.parents ?? []))].filter((p) => placedCenter.has(p))
      const desired = refs.length
        ? refs.reduce((s, p) => s + placedCenter.get(p)!, 0) / refs.length
        : gus.reduce((s, u) => s + u.seedY, 0) / gus.length
      return { key, gus, h, kind: gus[0].kind, parent, desired }
    })
    blocks.sort((a, b) => a.desired - b.desired || a.key.localeCompare(b.key))
    // The small gap is only for groups of the same kind and the same parent. Other neighbors are
    // separate groups.
    const gapBefore = blocks.map((b, i) =>
      i === 0 ? 0 : b.kind === blocks[i - 1].kind && b.parent === blocks[i - 1].parent ? COL_V_GAP : BLOCK_GAP,
    )

    // Merge neighbors that overlap into one cluster, and center the cluster's box on the mean of
    // the desired positions. Averaging the offset of each block instead would let one tall block
    // push the cluster away from its parent.
    type Member = { blk: (typeof blocks)[number]; off: number }
    const clusters: { members: Member[]; height: number; top: number }[] = []
    const recenter = (c: (typeof clusters)[number]) => {
      const meanDesired = c.members.reduce((s, m) => s + m.blk.desired, 0) / c.members.length
      c.top = meanDesired - c.height / 2
    }
    for (const blk of blocks) {
      const c = { members: [{ blk, off: blk.h / 2 }], height: blk.h, top: blk.desired - blk.h / 2 }
      clusters.push(c)
      while (clusters.length >= 2) {
        const cur = clusters[clusters.length - 1]
        const prev = clusters[clusters.length - 2]
        const gap = gapBefore[blocks.indexOf(cur.members[0].blk)]
        if (prev.top + prev.height + gap <= cur.top) break
        const base = prev.height + gap
        for (const m of cur.members) prev.members.push({ blk: m.blk, off: base + m.off })
        prev.height = base + cur.height
        recenter(prev)
        clusters.pop()
      }
    }

    for (const c of clusters) {
      for (const m of c.members) {
        let cursor = c.top + m.off - m.blk.h / 2 // `off` is the center of the block
        for (const u of m.blk.gus) {
          u.place(colLeft.get(r)!, cursor)
          if (u.id !== undefined) placedCenter.set(u.id, cursor + u.h / 2)
          cursor += u.h + COL_V_GAP
        }
      }
    }
  }
  return out
}

function layoutComponent(nodes: KNode[], edges: KEdge[], expanded: ReadonlySet<string>, prioritize?: (n: KNode) => boolean): Component {
  const { hubs, wrapped } = findHubs(nodes, edges, expanded, prioritize)
  const positioned = placeColumns(nodes, edges, hubs, wrapped)

  const posById = new Map(positioned.map((n) => [n.id, n]))
  const positionedEdges: PositionedEdge[] = []
  // Straight segments between the cards, not Dagre's splines, because no card stands
  // between two columns. An edge to a folded leaf has no target here; the hub's pill edge replaces it.
  for (const e of edges) {
    const a = posById.get(e.from)
    const b = posById.get(e.to)
    if (a && b) positionedEdges.push({ ...e, points: orthRoute(a, b) })
  }

  for (const hub of hubs) {
    if (!posById.has(hub.id)) continue
    for (const pill of hub.pills) {
      if (!posById.has(pill.id)) continue
      positionedEdges.push({ from: hub.id, to: pill.id, type: pill.type, points: orthRoute(posById.get(hub.id)!, posById.get(pill.id)!) })
    }
  }

  const xs = positioned.flatMap((n) => [n.x - n.width / 2, n.x + n.width / 2])
  const ys = positioned.flatMap((n) => [n.y - n.height / 2, n.y + n.height / 2])
  const width = xs.length ? Math.max(...xs) - Math.min(...xs) : NODE_WIDTH
  const height = ys.length ? Math.max(...ys) - Math.min(...ys) : NODE_HEIGHT
  const minX = xs.length ? Math.min(...xs) : 0
  const minY = ys.length ? Math.min(...ys) : 0
  for (const n of positioned) {
    n.x -= minX
    n.y -= minY
  }
  for (const e of positionedEdges) e.points = e.points.map((p) => ({ x: p.x - minX, y: p.y - minY }))
  return { nodes: positioned, edges: positionedEdges, width, height }
}

function placeBlockCells(b: LeafBlock, blockLeft: number, blockTop: number, out: PositionedNode[]): void {
  b.cells.forEach((cell, i) => {
    const col = Math.floor(i / b.rows)
    const row = i % b.rows
    const x = blockLeft + col * (NODE_WIDTH + LEAF_GAP_X) + NODE_WIDTH / 2
    const y = blockTop + row * (NODE_HEIGHT + LEAF_GAP_Y) + NODE_HEIGHT / 2
    out.push({ ...cell, x, y, width: NODE_WIDTH, height: NODE_HEIGHT })
  })
}

// Keeps the order of the caller, which must be stable.
function packComponents(components: Component[], gap = COMPONENT_GAP): Layout {
  if (components.length === 0) return { nodes: [], edges: [], width: 0, height: 0 }

  const margin = 28
  const allNodes: PositionedNode[] = []
  const allEdges: PositionedEdge[] = []
  let cursorY = margin
  let maxRight = 0

  for (const c of components) {
    const dx = margin
    const dy = cursorY
    for (const n of c.nodes) allNodes.push({ ...n, x: n.x + dx, y: n.y + dy })
    for (const e of c.edges) allEdges.push({ ...e, points: e.points.map((p) => ({ x: p.x + dx, y: p.y + dy })) })
    maxRight = Math.max(maxRight, dx + c.width)
    cursorY = dy + c.height + gap
  }

  return {
    nodes: allNodes,
    edges: allEdges,
    width: maxRight + margin,
    height: cursorY - gap + margin, // minus the gap after the last row
  }
}
