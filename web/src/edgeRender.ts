import { COLLAPSE_KIND, type Point } from './layout'
import type { EdgeType, KEdge, KNode } from './types'

const EDGE_CORNER = 7

function lerpTo(from: Point, to: Point, d: number): Point {
  const len = Math.hypot(to.x - from.x, to.y - from.y)
  if (len === 0) return { x: from.x, y: from.y }
  const t = Math.min(1, d / len)
  return { x: from.x + (to.x - from.x) * t, y: from.y + (to.y - from.y) * t }
}

// The corner radius is at most half of the shorter segment, so that short segments do not
// overshoot.
export function edgePath(points: Point[]): string {
  if (points.length < 3) return points.map((p, i) => `${i === 0 ? 'M' : 'L'} ${p.x},${p.y}`).join(' ')
  let d = `M ${points[0].x},${points[0].y}`
  for (let i = 1; i < points.length - 1; i++) {
    const prev = points[i - 1], cur = points[i], next = points[i + 1]
    const r = Math.min(EDGE_CORNER, Math.hypot(cur.x - prev.x, cur.y - prev.y) / 2, Math.hypot(next.x - cur.x, next.y - cur.y) / 2)
    const a = lerpTo(cur, prev, r)
    const b = lerpTo(cur, next, r)
    d += ` L ${a.x},${a.y} Q ${cur.x},${cur.y} ${b.x},${b.y}`
  }
  const last = points[points.length - 1]
  d += ` L ${last.x},${last.y}`
  return d
}

// A new edge type is dashed until somebody decides otherwise.
export function isDashedEdge(t: EdgeType): boolean {
  return t !== 'ownerReference'
}

const EDGE_LABELS: Record<EdgeType, string> = {
  ownerReference: 'owns',
  scheduledOn: 'runs on',
  selects: 'selects',
  routes: 'routes to',
  mounts: 'mounts',
  usesServiceAccount: 'runs as',
  binds: 'binds',
  refers: 'refers to',
  guards: 'guards',
  governs: 'governs',
  scrapes: 'scrapes',
}

function nodeLabel(n: KNode): string {
  const ns = n.namespace ? `${n.namespace}/` : ''
  return `${n.kind} ${ns}${n.name}`
}

// Takes a Map because it runs for every edge on every render.
export function edgeTitle(e: KEdge, byId: ReadonlyMap<string, KNode>): string {
  const fromN = byId.get(e.from)
  const toN = byId.get(e.to)
  const fromS = fromN ? nodeLabel(fromN) : e.from
  // The target is a "+N more" pill, which has no node. Its raw id must not appear in the tooltip.
  const toS = e.to.startsWith(`${COLLAPSE_KIND}:`) ? 'folded resources' : toN ? nodeLabel(toN) : e.to
  return `${fromS} ${EDGE_LABELS[e.type]} ${toS}`
}
