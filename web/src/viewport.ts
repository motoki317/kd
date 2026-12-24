// Camera math without DOM reads, because a headless browser cannot verify the animation
// (docs/live-debug.md).

export interface Box {
  x: number
  y: number
  width: number
  height: number
}

export interface Bounds {
  minX: number
  minY: number
  maxX: number
  maxY: number
  width: number
  height: number
}

export interface FitTransform {
  scale: number
  tx: number
  ty: number
}

export const FIT_PADDING = 60

// Boxes are positioned by their center.
export function boundingBox(nodes: Box[]): Bounds {
  const xs = nodes.flatMap((n) => [n.x - n.width / 2, n.x + n.width / 2])
  const ys = nodes.flatMap((n) => [n.y - n.height / 2, n.y + n.height / 2])
  const minX = Math.min(...xs)
  const maxX = Math.max(...xs)
  const minY = Math.min(...ys)
  const maxY = Math.max(...ys)
  return { minX, minY, maxX, maxY, width: maxX - minX, height: maxY - minY }
}

// A lone card may zoom in to 2.5. The cap falls to 1.4 as the framed area grows.
export function selectionMaxScale(w: number, h: number): number {
  return Math.max(1.4, Math.min(2.5, 1000 / Math.sqrt(Math.max(1, w * h))))
}

// The toolbar covers the top `topInset` pixels, so the frame starts below it.
export function fitBox(
  box: { minX: number; minY: number; maxX: number; maxY: number },
  view: { width: number; height: number; topInset: number },
  maxScale: number,
  padding = FIT_PADDING,
  breathing = 1,
): FitTransform {
  const availH = Math.max(1, view.height - view.topInset)
  const w = Math.max(1, box.maxX - box.minX)
  const h = Math.max(1, box.maxY - box.minY)
  const scale = Math.min((view.width - padding * 2) / w, Math.max(1, availH - padding * 2) / h, maxScale) * breathing
  const cx = (box.minX + box.maxX) / 2
  const cy = (box.minY + box.maxY) / 2
  return { scale, tx: view.width / 2 - cx * scale, ty: view.topInset + availH / 2 - cy * scale }
}

export function zoomScaleBounds(
  layout: { width: number; height: number },
  card: { width: number; height: number },
  view: { width: number; height: number; topInset: number },
): { min: number; max: number } {
  // Reuse fitBox so that manual zoom follows the same padding as a fit. The width guard keeps the
  // fitting area positive on a very narrow canvas.
  const fitView = { ...view, width: Math.max(view.width, FIT_PADDING * 2 + 1) }
  const fitScale = (size: { width: number; height: number }) =>
    fitBox({ minX: 0, minY: 0, maxX: size.width, maxY: size.height }, fitView, Number.POSITIVE_INFINITY).scale
  const min = Math.min(fitScale(layout), 1)
  const max = Math.min(3, fitScale(card))
  return { min, max: Math.max(min, max) }
}

// Fits the width only: a tall tree overflows and scrolls, because fitting its height would make the
// text unreadable. An axis that fits is centered. An axis that overflows is placed so that `focus`
// (layout coordinates) is as near to the center as possible without an empty gutter.
export function fitBoxFloored(
  box: { minX: number; minY: number; maxX: number; maxY: number },
  view: { width: number; height: number; topInset: number },
  opts: {
    maxScale: number
    minScale: number
    focus: { x: number; y: number }
    breathing?: number
    padding?: number
  },
): FitTransform {
  const padding = opts.padding ?? FIT_PADDING
  const breathing = opts.breathing ?? 1
  const availH = Math.max(1, view.height - view.topInset)
  const w = Math.max(1, box.maxX - box.minX)
  const scale = Math.max(Math.min((view.width - padding * 2) / w, opts.maxScale) * breathing, opts.minScale)
  const place = (start: number, size: number, lo: number, hi: number, f: number) => {
    const content = (hi - lo) * scale
    if (content <= size - padding * 2) return start + (size - content) / 2 - lo * scale
    const centred = start + size / 2 - f * scale
    const lower = start + size - padding - hi * scale // far edge of the content at the far edge of the frame
    const upper = start + padding - lo * scale // near edge of the content at the near edge of the frame
    return Math.min(Math.max(centred, lower), upper)
  }
  return {
    scale,
    tx: place(0, view.width, box.minX, box.maxX, opts.focus.x),
    ty: place(view.topInset, availH, box.minY, box.maxY, opts.focus.y),
  }
}

// An axis that overflows keeps covering its frame, and an axis that fits stays inside it. `content`
// is already multiplied by the scale.
export function clampPan(
  tx: number,
  ty: number,
  content: { width: number; height: number },
  view: { width: number; height: number; topInset?: number },
  padding = FIT_PADDING,
): { tx: number; ty: number } {
  const topInset = view.topInset ?? 0
  const xEnd = view.width - padding - content.width
  const yEnd = view.height - padding - content.height
  const minTx = Math.min(padding, xEnd)
  const maxTx = Math.max(padding, xEnd)
  const minTy = Math.min(topInset + padding, yEnd)
  const maxTy = Math.max(topInset + padding, yEnd)
  return {
    tx: Math.min(Math.max(tx, minTx), maxTx),
    ty: Math.min(Math.max(ty, minTy), maxTy),
  }
}
