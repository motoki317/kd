import { createSignal, onCleanup, onSettled } from 'solid-js'
import { NODE_HEIGHT, NODE_WIDTH } from '../../layout'
import { boundingBox, clampPan, fitBox, fitBoxFloored, FIT_PADDING, zoomScaleBounds, type FitTransform } from '../../viewport'

// Automatic fits stop here, because smaller cards are unreadable.
export const MIN_FIT_SCALE = 0.55

export function createCamera(src: {
  layout: () => { width: number; height: number }
  svg: () => SVGSVGElement | undefined
  // Overlays the top of the canvas. Fits and bounds use the area below it.
  toolbar: () => HTMLElement | undefined
  // A primary press released without panning.
  onClick: (target: EventTarget | null) => void
}) {
  // One update can move the camera twice, and a signal read lags its write. So every move starts from
  // this plain value.
  let view: FitTransform = { scale: 1, tx: 0, ty: 0 }
  const [drawn, setDrawn] = createSignal(view)
  const moveTo = (next: FitTransform) => {
    view = next
    setDrawn(next)
  }
  let pointerDown = false
  let dragging = false
  let startX = 0
  let startY = 0
  let lastX = 0
  let lastY = 0
  // px/ms, smoothed over recent moves.
  let vx = 0
  let vy = 0
  let lastMoveT = 0
  // Phones send no wheel events for a pinch. `touch-action: none` on the svg keeps the browser from
  // taking the gesture.
  const pinchPts = new Map<number, { x: number; y: number }>()
  let pinchDist = 0

  let animFrame = 0
  let cameraAnimating = false
  const cancelCameraAnimation = () => {
    cancelAnimationFrame(animFrame)
    animFrame = 0
    cameraAnimating = false
  }

  function animateTo(target: { scale: number; tx: number; ty: number }, duration = 360) {
    cancelCameraAnimation()
    const { scale: s0, tx: tx0, ty: ty0 } = view
    const t0 = performance.now()
    const tick = (now: number) => {
      const t = Math.min(1, (now - t0) / duration)
      const e = 1 - Math.pow(1 - t, 3)
      const nextScale = s0 + (target.scale - s0) * e
      const c = clampTranslate(
        tx0 + (target.tx - tx0) * e,
        ty0 + (target.ty - ty0) * e,
        nextScale,
      )
      moveTo({ scale: nextScale, ...c })
      if (t < 1) animFrame = requestAnimationFrame(tick)
      else {
        animFrame = 0
        cameraAnimating = false
      }
    }
    cameraAnimating = true
    animFrame = requestAnimationFrame(tick)
  }
  function snapTo(target: FitTransform) {
    moveTo({ scale: target.scale, ...clampTranslate(target.tx, target.ty, target.scale) })
  }
  const reclamp = () => snapTo(view)
  onCleanup(cancelCameraAnimation)

  function computeFitFor(
    minX: number,
    minY: number,
    maxX: number,
    maxY: number,
    maxScale: number,
    breathing = 1,
  ) {
    const rect = src.svg()!.getBoundingClientRect()
    const topInset = src.toolbar()?.getBoundingClientRect().height ?? 0
    return fitBox(
      { minX, minY, maxX, maxY },
      { width: rect.width, height: rect.height, topInset },
      maxScale,
      FIT_PADDING,
      breathing,
    )
  }

  function fitNodeSet(
    nodes: { x: number; y: number; width: number; height: number }[],
    maxScale: number | ((w: number, h: number) => number),
    breathing = 1,
  ) {
    const bb = boundingBox(nodes)
    const ms = typeof maxScale === 'function' ? maxScale(bb.width, bb.height) : maxScale
    return computeFitFor(bb.minX, bb.minY, bb.maxX, bb.maxY, ms, breathing)
  }

  // 0.92 leaves extra space around the matching cards.
  function fitLit(lit: { x: number; y: number; width: number; height: number }[]) {
    return fitNodeSet(lit, 1.4, 0.92)
  }

  // When the box does not fit at MIN_FIT_SCALE, `focus` stays in view.
  function computeFitFloored(
    minX: number,
    minY: number,
    maxX: number,
    maxY: number,
    opts: { maxScale: number; focus: { x: number; y: number } },
  ) {
    const rect = src.svg()!.getBoundingClientRect()
    const topInset = src.toolbar()?.getBoundingClientRect().height ?? 0
    return fitBoxFloored(
      { minX, minY, maxX, maxY },
      { width: rect.width, height: rect.height, topInset },
      { minScale: MIN_FIT_SCALE, ...opts },
    )
  }

  function fitNodeSetFloored(
    nodes: { x: number; y: number; width: number; height: number }[],
    maxScale: number | ((w: number, h: number) => number),
    focus?: { x: number; y: number },
  ) {
    const bb = boundingBox(nodes)
    const ms = typeof maxScale === 'function' ? maxScale(bb.width, bb.height) : maxScale
    const f = focus ?? { x: (bb.minX + bb.maxX) / 2, y: (bb.minY + bb.maxY) / 2 }
    return computeFitFloored(bb.minX, bb.minY, bb.maxX, bb.maxY, { maxScale: ms, focus: f })
  }

  type CanvasView = { width: number; height: number; topInset: number }
  function currentView(viewport?: { width: number; height: number; topInset?: number }): CanvasView {
    const rect = viewport ?? src.svg()!.getBoundingClientRect()
    return {
      width: rect.width,
      height: rect.height,
      topInset: viewport?.topInset ?? src.toolbar()?.getBoundingClientRect().height ?? 0,
    }
  }

  function clampTranslate(
    txv: number,
    tyv: number,
    scalev = view.scale,
    viewport?: { width: number; height: number; topInset?: number },
  ): { tx: number; ty: number } {
    const l = src.layout()
    if (!src.svg() || l.width === 0) return { tx: txv, ty: tyv }
    return clampPan(txv, tyv, { width: l.width * scalev, height: l.height * scalev }, currentView(viewport))
  }

  function scaleBounds(view: CanvasView): { min: number; max: number } {
    const l = src.layout()
    return zoomScaleBounds(
      { width: l.width, height: l.height },
      { width: NODE_WIDTH, height: NODE_HEIGHT },
      view,
    )
  }

  function zoomAt(clientX: number, clientY: number, factor: number) {
    const rect = src.svg()!.getBoundingClientRect()
    const mx = clientX - rect.left
    const my = clientY - rect.top
    const canvas = currentView(rect)
    const bounds = scaleBounds(canvas)
    const s = Math.min(Math.max(view.scale * factor, bounds.min), bounds.max)
    const c = clampTranslate(
      mx - ((mx - view.tx) / view.scale) * s,
      my - ((my - view.ty) / view.scale) * s,
      s,
      canvas,
    )
    moveTo({ scale: s, ...c })
  }

  // A trackpad pinch arrives as a wheel event with ctrlKey set. LINE and PAGE deltas come from a mouse
  // wheel, which zooms. PIXEL deltas come from a trackpad scroll, which pans.
  function onWheel(e: WheelEvent) {
    e.preventDefault()
    cancelCameraAnimation()
    const deltaScale = e.deltaMode === 0 ? 1 : e.deltaMode === 1 ? 10 : 20
    const isPinch = e.ctrlKey || e.metaKey
    const isMouseWheel = e.deltaMode !== 0
    if (isPinch || isMouseWheel) {
      const k = isPinch ? 0.012 : 0.006 // a pinch sends many small events
      zoomAt(e.clientX, e.clientY, Math.exp(-e.deltaY * deltaScale * k))
    } else {
      moveTo({ scale: view.scale, ...clampTranslate(view.tx - e.deltaX, view.ty - e.deltaY) })
    }
  }

  // Capturing the pointer on press would send a click on a node to the svg, so wait for real movement.
  function onPointerDown(e: PointerEvent) {
    if (e.pointerType === 'touch') {
      pinchPts.set(e.pointerId, { x: e.clientX, y: e.clientY })
      if (pinchPts.size >= 2) {
        // A third finger is ignored, so it cannot take over the pinch.
        if (pinchPts.size === 2) {
          const [a, b] = [...pinchPts.values()]
          pinchDist = Math.hypot(b.x - a.x, b.y - a.y)
        }
        pointerDown = false
        dragging = false
        cancelCameraAnimation()
        return
      }
    }
    pointerDown = true
    dragging = false
    startX = lastX = e.clientX
    startY = lastY = e.clientY
    vx = vy = 0
    lastMoveT = performance.now()
    cancelCameraAnimation()
  }
  function onPointerMove(e: PointerEvent) {
    if (pinchPts.has(e.pointerId)) pinchPts.set(e.pointerId, { x: e.clientX, y: e.clientY })
    if (pinchPts.size >= 2) {
      const [a, b] = [...pinchPts.values()]
      const dist = Math.hypot(b.x - a.x, b.y - a.y)
      if (pinchDist > 0 && dist > 0) zoomAt((a.x + b.x) / 2, (a.y + b.y) / 2, dist / pinchDist)
      pinchDist = dist
      return
    }
    if (!pointerDown) return
    if (!dragging && Math.hypot(e.clientX - startX, e.clientY - startY) > 4) {
      dragging = true
      try {
        src.svg()?.setPointerCapture(e.pointerId)
      } catch {
        /* pointer may already be gone */
      }
    }
    if (dragging) {
      const { tx: previousTx, ty: previousTy } = view
      const proposedTx = previousTx + (e.clientX - lastX)
      const proposedTy = previousTy + (e.clientY - lastY)
      const c = clampTranslate(proposedTx, proposedTy)
      moveTo({ scale: view.scale, ...c })
      // A clipped axis drops its velocity. Otherwise a release coasts into the edge or slows a move away
      // from it.
      const now = performance.now()
      const dt = Math.max(1, now - lastMoveT)
      vx = c.tx === proposedTx ? 0.6 * vx + 0.4 * ((c.tx - previousTx) / dt) : 0
      vy = c.ty === proposedTy ? 0.6 * vy + 0.4 * ((c.ty - previousTy) / dt) : 0
      lastMoveT = now
    }
    lastX = e.clientX
    lastY = e.clientY
  }

  function startMomentum() {
    vx = Math.max(-2.5, Math.min(2.5, vx))
    vy = Math.max(-2.5, Math.min(2.5, vy))
    let lastT = performance.now()
    const tick = (now: number) => {
      const dt = Math.min(40, now - lastT)
      lastT = now
      const decay = Math.exp(-dt * 0.008)
      vx *= decay
      vy *= decay
      const nx = view.tx + vx * dt
      const ny = view.ty + vy * dt
      const c = clampTranslate(nx, ny)
      moveTo({ scale: view.scale, ...c })
      if ((nx > c.tx && vx > 0) || (nx < c.tx && vx < 0)) vx = 0
      if ((ny > c.ty && vy > 0) || (ny < c.ty && vy < 0)) vy = 0
      if (Math.hypot(vx, vy) > 0.015) {
        animFrame = requestAnimationFrame(tick)
      } else {
        animFrame = 0
        cameraAnimating = false
      }
    }
    cameraAnimating = true
    animFrame = requestAnimationFrame(tick)
  }
  function onPointerUp(e: PointerEvent) {
    if (pinchPts.delete(e.pointerId) && pinchDist > 0) {
      // Continue as a pan from the finger that remains. Otherwise its next move jumps by the distance
      // between the two fingers.
      pinchDist = 0
      const rest = [...pinchPts.values()][0]
      if (rest) {
        pointerDown = true
        dragging = true
        startX = lastX = rest.x
        startY = lastY = rest.y
        vx = vy = 0
        lastMoveT = performance.now()
      }
      return
    }
    const wasDragging = dragging
    pointerDown = false
    dragging = false
    try {
      src.svg()?.releasePointerCapture(e.pointerId)
    } catch {
      /* not captured */
    }
    // About 400 px/s. A careful drag stays below it and stops where it is released.
    if (wasDragging) {
      if (Math.hypot(vx, vy) > 0.4) startMomentum()
      return
    }
    // Any button may pan, but only the primary one clicks.
    if (e.button === 0) src.onClick(e.target)
  }

  // iOS Safari ignores `touch-action: none` for a pinch and zooms the page, so cancel its gesture
  // events. Solid's delegated listeners are passive and cannot do that. `user-scalable=no` would also
  // block accessibility zoom of the text.
  onSettled(() => {
    const svg = src.svg()
    if (!svg) return
    const preventGesture = (e: Event) => e.preventDefault()
    svg.addEventListener('gesturestart', preventGesture)
    svg.addEventListener('gesturechange', preventGesture)
    return () => {
      svg.removeEventListener('gesturestart', preventGesture)
      svg.removeEventListener('gesturechange', preventGesture)
    }
  })

  return {
    scale: () => drawn().scale,
    tx: () => drawn().tx,
    ty: () => drawn().ty,
    animating: () => cameraAnimating,
    animateTo,
    snapTo,
    reclamp,
    fitNodeSet,
    fitNodeSetFloored,
    fitLit,
    onWheel,
    onPointerDown,
    onPointerMove,
    onPointerUp,
  }
}
