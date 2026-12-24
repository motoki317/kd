import type { KNode } from '../types'
import {
  byName,
  type CollapseMeta,
  type Component,
  COMPONENT_GAP,
  KIND_HEADER_HEIGHT,
  type Layout,
  LEAF_GAP_X,
  LEAF_GAP_Y,
  NODE_HEIGHT,
  NODE_WIDTH,
  type PositionedEdge,
  type PositionedNode,
  TARGET_ASPECT,
} from './core'
import { pillCell, splitForFold } from './collapse'

function placeGridCells(cells: Array<KNode & { _collapse?: CollapseMeta }>, grid: { cols: number }): PositionedNode[] {
  return cells.map((cell, i) => {
    const row = Math.floor(i / grid.cols)
    const col = i % grid.cols
    const x = col * (NODE_WIDTH + LEAF_GAP_X) + NODE_WIDTH / 2
    const y = KIND_HEADER_HEIGHT + row * (NODE_HEIGHT + LEAF_GAP_Y) + NODE_HEIGHT / 2
    const { _collapse, ...rest } = cell
    return { ...rest, x, y, width: NODE_WIDTH, height: NODE_HEIGHT, ...(_collapse ? { collapse: _collapse } : {}) }
  })
}

// It returns no edges: lines across the boxes would trace no path.
export function layoutGraphByKind(
  nodes: KNode[],
  expanded: ReadonlySet<string> = new Set(),
  prioritize?: (n: KNode) => boolean,
): Layout {
  if (nodes.length === 0) return { nodes: [], edges: [], width: 0, height: 0 }

  const byKind = new Map<string, KNode[]>()
  for (const n of nodes) {
    if (!byKind.has(n.kind)) byKind.set(n.kind, [])
    byKind.get(n.kind)!.push(n)
  }

  const components: Component[] = []
  for (const [kind, list] of [...byKind.entries()].sort(([a], [b]) => a.localeCompare(b))) {
    const key = `kind:${kind}`
    const isExpanded = expanded.has(key)
    const { visible, hidden, pillIndex } = splitForFold(list, isExpanded, byName, prioritize)
    const cells: Array<KNode & { _collapse?: CollapseMeta }> = [...visible]
    if (hidden.length) cells.splice(pillIndex, 0, pillCell({ key, groupKind: kind, hidden, expanded: isExpanded }))

    const grid = gridDims(cells.length)
    const positioned = placeGridCells(cells, grid)
    components.push({
      nodes: positioned,
      edges: [],
      width: grid.w,
      height: KIND_HEADER_HEIGHT + grid.h,
    })
  }

  // Wider than COMPONENT_GAP, so that the backgrounds of two kind boxes do not touch.
  const KIND_BOX_GAP = 64
  return packComponentsGrid(components, KIND_BOX_GAP)
}

export interface KindGroup {
  kind: string
  // Includes the resources folded behind the pill.
  count: number
  x: number
  y: number
  width: number
  height: number
}

export function kindGroups(layout: Layout): KindGroup[] {
  const groups = new Map<string, { minX: number; minY: number; maxX: number; maxY: number; count: number }>()
  for (const n of layout.nodes) {
    // A pill belongs to the box of the kind that it folds.
    const kind = n.collapse ? n.collapse.groupKind : n.kind
    const add = n.collapse ? n.collapse.hidden.length : 1
    const left = n.x - n.width / 2
    const right = n.x + n.width / 2
    const top = n.y - n.height / 2
    const bottom = n.y + n.height / 2
    const cur = groups.get(kind)
    if (!cur) {
      groups.set(kind, { minX: left, minY: top, maxX: right, maxY: bottom, count: add })
    } else {
      cur.minX = Math.min(cur.minX, left)
      cur.minY = Math.min(cur.minY, top)
      cur.maxX = Math.max(cur.maxX, right)
      cur.maxY = Math.max(cur.maxY, bottom)
      cur.count += add
    }
  }
  return [...groups.entries()]
    .sort(([a], [b]) => a.localeCompare(b))
    .map(([kind, r]) => ({
      kind,
      count: r.count,
      x: r.minX,
      y: r.minY - KIND_HEADER_HEIGHT,
      width: r.maxX - r.minX,
      height: r.maxY - r.minY + KIND_HEADER_HEIGHT,
    }))
}

function gridDims(n: number): { cols: number; rows: number; w: number; h: number } {
  const cols = Math.min(n, Math.ceil(Math.sqrt(n * TARGET_ASPECT)))
  const rows = Math.ceil(n / cols)
  return {
    cols,
    rows,
    w: cols * NODE_WIDTH + (cols - 1) * LEAF_GAP_X,
    h: rows * NODE_HEIGHT + (rows - 1) * LEAF_GAP_Y,
  }
}

// Tries each column count and keeps the one whose shape is closest to a landscape screen. A width
// limit instead would put wide boxes in one column. The shape comes from the content, not from the
// window, so a resize moves nothing.
function packComponentsGrid(components: Component[], gap = COMPONENT_GAP): Layout {
  if (components.length === 0) return { nodes: [], edges: [], width: 0, height: 0 }

  const margin = 28
  const n = components.length
  const GRID_TARGET_ASPECT = 1.6

  let best: { cols: number; colW: number[]; rowH: number[]; w: number; h: number } | null = null
  for (let cols = 1; cols <= n; cols++) {
    const rows = Math.ceil(n / cols)
    const colW = new Array(cols).fill(0)
    const rowH = new Array(rows).fill(0)
    components.forEach((c, i) => {
      const col = i % cols
      const row = Math.floor(i / cols)
      colW[col] = Math.max(colW[col], c.width)
      rowH[row] = Math.max(rowH[row], c.height)
    })
    const w = colW.reduce((a, b) => a + b, 0) + (cols - 1) * gap
    const h = rowH.reduce((a, b) => a + b, 0) + (rows - 1) * gap
    const score = Math.abs(w / h - GRID_TARGET_ASPECT)
    if (!best || score < Math.abs(best.w / best.h - GRID_TARGET_ASPECT)) best = { cols, colW, rowH, w, h }
  }

  const { cols, colW, rowH } = best!
  const colX: number[] = []
  let x = margin
  for (const cw of colW) {
    colX.push(x)
    x += cw + gap
  }
  const rowY: number[] = []
  let y = margin
  for (const rh of rowH) {
    rowY.push(y)
    y += rh + gap
  }

  const allNodes: PositionedNode[] = []
  const allEdges: PositionedEdge[] = []
  components.forEach((c, i) => {
    const dx = colX[i % cols]
    const dy = rowY[Math.floor(i / cols)]
    for (const node of c.nodes) allNodes.push({ ...node, x: node.x + dx, y: node.y + dy })
    for (const e of c.edges) allEdges.push({ ...e, points: e.points.map((p) => ({ x: p.x + dx, y: p.y + dy })) })
  })

  return {
    nodes: allNodes,
    edges: allEdges,
    width: best!.w + margin * 2,
    height: best!.h + margin * 2,
  }
}
