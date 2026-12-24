import { CLUSTER_SCOPE } from './api'
import type { KNode } from './types'
import { byName, type Layout, type PositionedNode } from './layout'
import { resourceOf, type CapResource } from './resource'

// The Nodes view: docs/ADR/20260603-nodes-capacity-usage-visualization.md.

// Track length of the largest node. Long, so that one very large node does not make the bars of the
// other nodes unreadable.
const CAP_TRACK_MAX = 1080
const CAP_TRACK_MIN = 130 // keeps a tiny node readable and clickable
const CAP_ROW_LEFT = 48 // also holds the "Req"/"Use" axis labels
const CAP_LABEL_H = 22 // node name and Pod count, above the bars
export const CAP_BAR_H = 18
const CAP_BAR_GAP = 3
const CAP_ROW_GAP = 26
export const CAP_BULLET_BAR_H = 11
export const CAP_BULLET_BAR_GAP = 2
const CAP_BULLET_H = CAP_BULLET_BAR_H * 2 + CAP_BULLET_BAR_GAP
const CAP_BULLET_GAP = 8
export const CAP_BULLET_PAD = 7
const CAP_BULLET_AXIS_W = 30 // holds the "Use"/"Req" axis label
// Two or more narrower healthy Pods fold into the "small pods" block. Any other narrow segment grows
// to this width. Not a minimum for all: many near-zero Pods would fill an almost empty bar.
const CAP_SEG_FOLD = 4
const CAP_MIN_SEG = 4 // keeps a single block visible and clickable
const CAP_TOP = 28
const CAP_BOTTOM_PAD = 12
const CAP_BAR_VALUE_W = 120 // for the "value / capacity" label after each bar
// SVG text does not reflow, so the card width comes from an estimate of the text width. Estimate
// high: a low estimate lets the text cross the card border.
const CAP_HEADER_INSET = 26
const CAP_HEADER_CHAR_W = 6.6 // 12px header font
const CAP_BULLET_CHAR_W = 6.2 // 11px Pod-name font
// Pod bars use the scale of the node tracks, so their lengths compare directly.
const CAP_BULLET_NAME_H = 14
const CAP_BULLET_CARD_H = CAP_BULLET_PAD + CAP_BULLET_NAME_H + CAP_BULLET_H + CAP_BULLET_PAD

export interface CapSeg {
  node: KNode
  use: number // canonical units, 0 when unknown
  req?: number // undefined when no container sets a request
  lim?: number
  over: boolean // usage exceeds request
  nearLimit: boolean // usage within 90% of the limit
  x: number
  y: number
  width: number
  height: number
  // The bordered card of an expanded Pod. Absent on collapsed-bar segments.
  box?: { x: number; y: number; width: number; height: number }
  // The width to fit when the operator clicks the card: the bars and their labels. The card spans
  // the whole node, so fitting all of it would zoom out.
  focusW?: number
}

// One block for several Pods. 'other': every Pod outside the selected namespace. 'small': Pods of
// the selected namespace that are too small to draw one by one.
export interface CapAggregate {
  variant: 'small' | 'other'
  count: number
  use: number
  req: number
  x: number
  y: number
  width: number
  height: number
  // Only on the expanded "other namespaces" row.
  box?: { x: number; y: number; width: number; height: number }
  focusW?: number // see CapSeg.focusW
}

interface CapBarItem {
  node: KNode
  use: number
  req?: number
  lim?: number
  over: boolean
  nearLimit: boolean
}

// Unhealthy and near-limit Pods never fold, because the block would hide the problem. Each gets at
// least CAP_SEG_FOLD, so many tiny ones make the bar slightly longer than the sum.
function buildCapBar(
  items: CapBarItem[],
  valueOf: (d: CapBarItem) => number,
  scale: number,
  x0: number,
  y: number,
  height: number,
): { segs: CapSeg[]; small?: CapAggregate; folded: KNode[]; endX: number } {
  const sized = items.map((d) => ({ d, w: valueOf(d) * scale }))
  const foldable = (s: { d: CapBarItem; w: number }) => s.w < CAP_SEG_FOLD && s.d.node.health === 'Healthy' && !s.d.nearLimit
  const smallItems = sized.filter(foldable)
  const fold = smallItems.length >= 2
  const segs: CapSeg[] = []
  const folded: KNode[] = []
  let x = x0
  for (const s of sized) {
    if (fold && foldable(s)) {
      folded.push(s.d.node)
      continue
    }
    const width = Math.max(CAP_SEG_FOLD, s.w)
    segs.push({ ...s.d, x, y, width, height })
    x += width
  }
  let small: CapAggregate | undefined
  if (fold) {
    const sumV = smallItems.reduce((a, s) => a + valueOf(s.d), 0)
    const use = smallItems.reduce((a, s) => a + s.d.use, 0)
    const req = smallItems.reduce((a, s) => a + (s.d.req ?? 0), 0)
    const width = Math.max(CAP_MIN_SEG, sumV * scale)
    small = { variant: 'small', count: smallItems.length, use, req, x, y, width, height }
    x += width
  }
  return { segs, small, folded, endX: x }
}

// "own" means Pods of the selected namespace, "other" means the rest. In cluster scope every Pod is
// "own".
export interface CapRow {
  host: string
  label: string
  node?: KNode // undefined for the "Unscheduled" bucket
  cap?: number // allocatable, the end of the Req bar; undefined when unknown
  useCap?: number // physical capacity, the end of the Use bar; allocatable when not reported
  reqTotal: number
  useTotal: number
  ownCount: number // includes the Pods folded into smallUseSeg
  otherCount: number
  allPodIds: string[] // own and other, so that capRowBoxFor can frame the row of a folded Pod
  nodeUse?: number // from NodeMetrics, all namespaces
  overcommit: boolean // the sum of requests exceeds capacity
  expanded: boolean
  x: number
  y: number
  width: number
  height: number
  trackY: number // top of the Use bar
  trackW: number // Req bar
  useTrackW: number // Use bar
  reqBarY: number
  useSegs: CapSeg[]
  reqSegs: CapSeg[]
  smallUseSeg?: CapAggregate
  smallReqSeg?: CapAggregate
  otherUseSeg?: CapAggregate
  otherReqSeg?: CapAggregate
  bullets: CapSeg[] // present only when expanded
  otherBullet?: CapAggregate
}

// `nodes` holds the selection box of each Pod segment and Node header, so selection, search, and
// fit work as in the other layouts.
export interface CapacityLayout extends Layout {
  rows: CapRow[]
  scale: number
  hasUsage: boolean
}

export function layoutGraphByCapacity(
  nodes: KNode[],
  usage: Record<string, { cpuMilli?: number; memBytes?: number }> | undefined,
  resource: CapResource,
  // '' or the cluster sentinel makes every Pod "own".
  currentNamespace: string,
  expanded: ReadonlySet<string> = new Set(),
): CapacityLayout {
  const base: CapacityLayout = { nodes: [], edges: [], width: 0, height: 0, rows: [], scale: 1, hasUsage: false }
  if (nodes.length === 0) return base

  const hasUsage = !!usage && Object.keys(usage).length > 0
  const useOf = (id: string): number => {
    const u = usage?.[id]
    return (u ? resourceOf(u, resource) : undefined) ?? 0
  }

  const clusterScope = currentNamespace === '' || currentNamespace === CLUSTER_SCOPE
  const isOwn = (p: KNode) => clusterScope || p.namespace === currentNamespace

  const nodeByName = new Map<string, KNode>()
  for (const n of nodes) if (n.kind === 'Node') nodeByName.set(n.name, n)

  const podsByHost = new Map<string, KNode[]>()
  const ORPHAN = '__orphan__'
  for (const n of nodes) {
    if (n.kind !== 'Pod') continue
    const key = n.host && nodeByName.has(n.host) ? n.host : ORPHAN
    if (!podsByHost.has(key)) podsByHost.set(key, [])
    podsByHost.get(key)!.push(n)
  }
  // Nodes that run Pods of the selected namespace come first, so nobody has to search for them.
  const hostHasOwn = (host: string) => !clusterScope && (podsByHost.get(host) ?? []).some(isOwn)
  const hostNames = [...nodeByName.keys()].sort(
    (a, b) => Number(hostHasOwn(b)) - Number(hostHasOwn(a)) || a.localeCompare(b),
  )
  if (podsByHost.has(ORPHAN)) hostNames.push(ORPHAN)

  let maxCap = 0
  let maxDemand = 0
  for (const host of hostNames) {
    const node = nodeByName.get(host)
    const total = resourceOf(node?.capacityRes, resource) ?? resourceOf(node?.allocatable, resource)
    if (total) maxCap = Math.max(maxCap, total)
    let use = 0
    let req = 0
    for (const p of podsByHost.get(host) ?? []) {
      use += useOf(p.id)
      req += resourceOf(p.requests, resource) ?? 0
    }
    maxDemand = Math.max(maxDemand, use, req)
  }
  // Include demand, because the "Unscheduled" bucket has no capacity. A pending Pod that requests
  // more than the largest node would otherwise draw a track far off the canvas.
  const scale = CAP_TRACK_MAX / (Math.max(maxCap, maxDemand) || 1)

  const rows: CapRow[] = []
  const posNodes: PositionedNode[] = []
  let cursorY = CAP_TOP
  let maxRight = CAP_ROW_LEFT + CAP_TRACK_MIN

  for (const host of hostNames) {
    const nodeCard = nodeByName.get(host)
    const cap = resourceOf(nodeCard?.allocatable, resource)
    const useCap = resourceOf(nodeCard?.capacityRes, resource) ?? cap
    const all = podsByHost.get(host) ?? []
    const ownPods = all.filter(isOwn)
    const otherPods = all.filter((p) => !isOwn(p))

    const segData: CapBarItem[] = ownPods.map((p) => {
      const use = useOf(p.id)
      const req = resourceOf(p.requests, resource)
      const lim = resourceOf(p.limits, resource)
      return {
        node: p,
        use,
        req,
        lim,
        over: req !== undefined && use > req,
        nearLimit: lim !== undefined && lim > 0 && use >= 0.9 * lim,
      }
    })
    // Largest Pods first, then by name, so that the order survives patches.
    segData.sort((a, b) => Math.max(b.use, b.req ?? 0) - Math.max(a.use, a.req ?? 0) || byName(a.node, b.node))
    const otherUse = otherPods.reduce((s, p) => s + useOf(p.id), 0)
    const otherReq = otherPods.reduce((s, p) => s + (resourceOf(p.requests, resource) ?? 0), 0)
    const ownUseTotal = segData.reduce((s, d) => s + d.use, 0)
    const ownReqTotal = segData.reduce((s, d) => s + (d.req ?? 0), 0)
    const useTotal = ownUseTotal + otherUse
    const reqTotal = ownReqTotal + otherReq
    // Two track lengths on one scale: Req ends at allocatable, Use at physical capacity.
    const trackW = Math.max(CAP_TRACK_MIN, (cap ?? Math.max(useTotal, reqTotal)) * scale)
    const useTrackW = Math.max(CAP_TRACK_MIN, (useCap ?? Math.max(useTotal, reqTotal)) * scale)
    // The full name with its DNS domain, because the header has its own line. Its length sets the
    // card width below.
    const label = host === ORPHAN ? 'Unscheduled' : host
    const overcommit = cap !== undefined && reqTotal > cap

    const headerY = cursorY
    const useBarY = headerY + CAP_LABEL_H
    const reqBarY = useBarY + CAP_BAR_H + CAP_BAR_GAP

    // Without metrics-server the Use bar shows requests.
    const useBar = buildCapBar(segData, (d) => (hasUsage ? d.use : d.req ?? 0), scale, CAP_ROW_LEFT, useBarY, CAP_BAR_H)
    const useSegs = useBar.segs
    const smallUseSeg = useBar.small
    let otherUseSeg: CapAggregate | undefined
    if (otherPods.length) {
      const width = Math.max(CAP_MIN_SEG, (hasUsage ? otherUse : otherReq) * scale)
      otherUseSeg = { variant: 'other', count: otherPods.length, use: otherUse, req: otherReq, x: useBar.endX, y: useBarY, width, height: CAP_BAR_H }
    }

    const reqBar = buildCapBar(
      segData.filter((d) => d.req !== undefined),
      (d) => d.req ?? 0,
      scale,
      CAP_ROW_LEFT,
      reqBarY,
      CAP_BAR_H,
    )
    const reqSegs = reqBar.segs
    const smallReqSeg = reqBar.small
    let otherReqSeg: CapAggregate | undefined
    if (otherPods.length && otherReq > 0) {
      const width = Math.max(CAP_MIN_SEG, otherReq * scale)
      otherReqSeg = { variant: 'other', count: otherPods.length, use: otherUse, req: otherReq, x: reqBar.endX, y: reqBarY, width, height: CAP_BAR_H }
    }

    // A folded Pod anchors at the "small pods" block, so that search and selection still find it.
    for (const s of useSegs) {
      posNodes.push({ ...s.node, x: s.x + s.width / 2, y: useBarY + CAP_BAR_H / 2, width: s.width, height: CAP_BAR_H })
    }
    if (smallUseSeg) {
      for (const n of useBar.folded) {
        posNodes.push({ ...n, x: smallUseSeg.x + smallUseSeg.width / 2, y: useBarY + CAP_BAR_H / 2, width: smallUseSeg.width, height: CAP_BAR_H })
      }
    }

    let bottom = reqBarY + CAP_BAR_H
    const isExpanded = expanded.has(`host:${host}`)
    const bullets: CapSeg[] = []
    let otherBullet: CapAggregate | undefined

    const barEnd = Math.max(
      useBar.endX,
      reqBar.endX,
      otherUseSeg ? otherUseSeg.x + otherUseSeg.width : 0,
      otherReqSeg ? otherReqSeg.x + otherReqSeg.width : 0,
    )
    const valEnd = Math.max(trackW, useTrackW, useTotal * scale, reqTotal * scale)
    // The renderer adds "/ cap" or " · T/cap on node" to the Pod count. Reserve room for it.
    const podCapChars = (nodeCard?.allocatable?.pods ?? 0) > 1 ? (otherPods.length ? 18 : 7) : 0
    const headerChars = label.length + 10 + (otherPods.length ? 15 : 0) + podCapChars + (overcommit ? 13 : 0)
    const headerRight = CAP_ROW_LEFT - CAP_HEADER_INSET + headerChars * CAP_HEADER_CHAR_W
    // Pod bars start at the left edge of the node bars, so the axis labels need room to the left.
    const cardX = CAP_ROW_LEFT - CAP_BULLET_AXIS_W
    let podNameRight = 0
    if (isExpanded) {
      for (const d of segData) podNameRight = Math.max(podNameRight, cardX + 8 + d.node.name.length * CAP_BULLET_CHAR_W + CAP_BULLET_PAD)
      if (otherPods.length) podNameRight = Math.max(podNameRight, cardX + 8 + `other namespaces · ${otherPods.length} pods`.length * CAP_BULLET_CHAR_W + CAP_BULLET_PAD)
    }
    const contentRight = Math.max(
      CAP_ROW_LEFT + Math.max(trackW, useTrackW),
      barEnd,
      CAP_ROW_LEFT + valEnd + CAP_BAR_VALUE_W,
      headerRight,
      podNameRight,
    )

    const barX = CAP_ROW_LEFT
    const barExtent = (value: number, ref: number | undefined) => Math.max(CAP_MIN_SEG, Math.max(value, ref ?? 0) * scale)
    const cardW = contentRight - cardX
    if (isExpanded && (segData.length || otherPods.length)) {
      let by = bottom + CAP_BULLET_GAP
      for (const d of segData) {
        const useBarY = by + CAP_BULLET_PAD + CAP_BULLET_NAME_H
        const regionMax = Math.max(barExtent(d.use, d.lim), barExtent(d.use, d.req))
        const focusW = Math.min(cardW, CAP_BULLET_AXIS_W + regionMax + CAP_BAR_VALUE_W)
        bullets.push({ ...d, x: barX, y: useBarY, width: regionMax, height: CAP_BULLET_H, box: { x: cardX, y: by, width: cardW, height: CAP_BULLET_CARD_H }, focusW })
        by += CAP_BULLET_CARD_H + CAP_BULLET_GAP
      }
      if (otherPods.length) {
        const useBarY = by + CAP_BULLET_PAD + CAP_BULLET_NAME_H
        const regionMax = Math.max(barExtent(otherUse, undefined), barExtent(otherReq, undefined))
        const focusW = Math.min(cardW, CAP_BULLET_AXIS_W + regionMax + CAP_BAR_VALUE_W)
        otherBullet = { variant: 'other', count: otherPods.length, use: otherUse, req: otherReq, x: barX, y: useBarY, width: regionMax, height: CAP_BULLET_H, box: { x: cardX, y: by, width: cardW, height: CAP_BULLET_CARD_H }, focusW }
        by += CAP_BULLET_CARD_H + CAP_BULLET_GAP
      }
      bottom = by - CAP_BULLET_GAP
    }

    if (nodeCard) {
      posNodes.push({ ...nodeCard, x: CAP_ROW_LEFT + 70, y: headerY + CAP_LABEL_H / 2, width: 140, height: CAP_LABEL_H })
    }

    const rowRight = contentRight
    maxRight = Math.max(maxRight, rowRight)
    rows.push({
      host,
      label,
      node: nodeCard,
      cap,
      useCap,
      reqTotal,
      useTotal,
      ownCount: ownPods.length,
      otherCount: otherPods.length,
      allPodIds: all.map((p) => p.id),
      nodeUse: nodeCard ? useOf(nodeCard.id) || undefined : undefined,
      overcommit,
      expanded: isExpanded,
      x: CAP_ROW_LEFT,
      y: headerY,
      width: rowRight - CAP_ROW_LEFT,
      height: bottom - headerY,
      trackY: useBarY,
      trackW,
      useTrackW,
      reqBarY,
      useSegs,
      reqSegs,
      smallUseSeg,
      smallReqSeg,
      otherUseSeg,
      otherReqSeg,
      bullets,
      otherBullet,
    })
    cursorY = bottom + CAP_ROW_GAP
  }

  return {
    nodes: posNodes,
    edges: [],
    width: maxRight + CAP_ROW_LEFT,
    height: cursorY - CAP_ROW_GAP + CAP_BOTTOM_PAD,
    rows,
    scale,
    hasUsage,
  }
}

// `unitRef` selects the unit. Pass the node's physical capacity for both bars: a 1-core node has
// about 940m allocatable, so its bars would otherwise read "0.06 / 1" and "480m / 940m".
export function formatPair(
  value: number | undefined,
  cap: number | undefined,
  res: CapResource,
  unitRef?: number,
): { value: string; cap: string } {
  if (cap === undefined) return { value: formatQuantity(value, res), cap: '' }
  const ref = unitRef ?? cap
  // A tiny non-zero value must not display as "0", so it uses its own unit.
  const truthful = (v: number | undefined, s: string) => (v !== undefined && v > 0 && parseFloat(s) === 0 ? formatQuantity(v, res) : s)
  if (res === 'cpu') {
    const cores = ref >= 1000
    const f = (v: number | undefined) => (v === undefined ? '—' : cores ? `${+(v / 1000).toFixed(2)}` : `${Math.round(v)}m`)
    return { value: truthful(value, f(value)), cap: truthful(cap, f(cap)) }
  }
  const { div, unit, decimals } = binaryUnit(ref)
  const f = (v: number | undefined) => (v === undefined ? '—' : `${+(v / div).toFixed(decimals)}${unit}`)
  return { value: truthful(value, f(value)), cap: truthful(cap, f(cap)) }
}

const MEM_UNITS = ['B', 'Ki', 'Mi', 'Gi', 'Ti', 'Pi']
function binaryUnit(ref: number): { div: number; unit: string; decimals: number } {
  let i = 0
  let n = ref
  while (n >= 1024 && i < MEM_UNITS.length - 1) {
    n /= 1024
    i++
  }
  return { div: 1024 ** i, unit: MEM_UNITS[i], decimals: i > 0 ? 1 : 0 }
}

export function formatQuantity(v: number | undefined, res: CapResource): string {
  if (v === undefined) return '—'
  if (res === 'cpu') {
    if (v === 0) return '0'
    if (v < 1000) return `${Math.round(v)}m`
    return `${+(v / 1000).toFixed(2)}`
  }
  if (v === 0) return '0'
  const { div, unit, decimals } = binaryUnit(v)
  return `${+(v / div).toFixed(decimals)}${unit}` // "8Gi", not "8.0Gi"
}
