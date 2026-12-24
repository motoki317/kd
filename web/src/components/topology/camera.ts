import { createSignal, onCleanup, onSettled } from 'solid-js'
import { NODE_HEIGHT, NODE_WIDTH } from '../../layout'
import { boundingBox, clampPan, fitBox, fitBoxFloored, FIT_PADDING, zoomScaleBounds, type FitTransform } from '../../viewport'

// Floor for the auto-fit scale. Below this, cards shrink past legibility (names fade out at the
// 0.45 labels-hidden threshold), so a resource-dense view that can't fit at this scale opens
// zoomed to the floor on its first resources instead of fitting everything into an unreadable speck.
export const MIN_FIT_SCALE = 0.55

// The canvas camera: the pan/zoom transform and everything that moves it (gestures, momentum, animated
// moves), kept inside the layout's bounds. The host decides WHEN to frame something; this decides how.
// Must be called during component setup (it registers onSettled + onCleanup on the calling owner).
export function createCamera(src: {
  layout: () => { width: number; height: number }
  svg: () => SVGSVGElement | undefined
  // The control bar overlays the top of the canvas; fits and bounds use the area below it.
  toolbar: () => HTMLElement | undefined
  // A primary press released without panning.
  onClick: (target: EventTarget | null) => void
}) {
  // A signal read lags its write until the flush, and one update can move the camera twice (a fit,
  // then a reclamp), so every move starts from this plain value and the signal only draws it.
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
  // Pointer velocity (px/ms), EMA-smoothed across recent moves, for the flick-to-coast momentum on
  // drag release.
  let vx = 0
  let vy = 0
  let lastMoveT = 0
  // Two-finger pinch zoom (touch). Phones send no wheel events, so without this the graph simply
  // could not be zoomed on a touch screen (the only zoom paths were wheel/trackpad and keyboard).
  // Tracks live touch points by pointerId; at exactly two the gesture switches from pan to zoom.
  // touch-action: none on the svg (index.css) keeps the browser from stealing these as native
  // scroll/zoom and cancelling the pointer stream.
  const pinchPts = new Map<number, { x: number; y: number }>()
  let pinchDist = 0

  // Smoothly animate viewport (tx/ty/scale) to a target over ~360ms with easeOutCubic.
  // Replaces the prior "snap-instantly" updates so namespace/view switches and selection focus
  // changes glide instead of jumping — easier for a human to track what just changed.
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
  // Move there at once, for the first frame and for viewport changes the user did not ask to watch.
  function snapTo(target: FitTransform) {
    moveTo({ scale: target.scale, ...clampTranslate(target.tx, target.ty, target.scale) })
  }
  const reclamp = () => snapTo(view)
  onCleanup(cancelCameraAnimation)

  // computeFitFor: scale + translate that frames the given bounds into the SVG viewport with the
  // given padding. Caps max scale so single-card selections don't zoom in to absurd sizes.
  // computeFitFor reads the live viewport (the SVG rect + the overlaying toolbar's height) and
  // delegates the framing geometry to the pure fitBox (viewport.ts), which the unit tests pin.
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

  // fitNodeSet: frames a set of cards. boundingBox + selectionMaxScale + fitBox are
  // pure (viewport.ts); this just threads the live viewport in via computeFitFor. maxScale is a
  // constant for fit-all or selectionMaxScale for a selection (it needs the box dims, hence the fn form).
  function fitNodeSet(
    nodes: { x: number; y: number; width: number; height: number }[],
    maxScale: number | ((w: number, h: number) => number),
    breathing = 1,
  ) {
    const bb = boundingBox(nodes)
    const ms = typeof maxScale === 'function' ? maxScale(bb.width, bb.height) : maxScale
    return computeFitFor(bb.minX, bb.minY, bb.maxX, bb.maxY, ms, breathing)
  }

  // fitLit frames a lit node set at the standard 1.4× cap, then eases it out by ×0.92 for the same
  // breathing room the manual Fit leaves. Most callers animate straight to it; the automatic filter-fit
  // first checks the returned scale against the legibility floor before committing.
  function fitLit(lit: { x: number; y: number; width: number; height: number }[]) {
    return fitNodeSet(lit, 1.4, 0.92)
  }

  // Floored variants of the two above: like computeFitFor/fitNodeSet but they never zoom out past
  // MIN_FIT_SCALE — instead of shrinking a huge graph to an unreadable speck they pin to the floor and
  // frame around `focus` (the selected card for a selection, the top-left corner for a plain fit-all),
  // keeping as much of the rest in view as legibility allows. The shared answer to the operator's "auto-
  // fit zooms out too far, the text becomes unreadable". The pure math lives in viewport.ts (unit-tested).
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

  // fitNodeSetFloored frames a node set with the floor applied, centring on `focus` (the selected card's
  // centre) when the set is too big to fit legibly. focus defaults to the box centre so a caller that
  // just wants a floored-and-centred frame can omit it.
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

  // clampTranslate keeps an overflowing layout covering the visible frame below the toolbar and a
  // fitting layout fully inside it. A prospective scale lets zoom and animated fits clamp before
  // the camera moves.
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

  // Zoom toward a screen point, keeping the graph point under it fixed.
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

  // Wheel handling distinguishes three gestures, matching the conventions Mac users expect (see
  // github.com/arto-app/Arto renderer/src/base-viewer-controller.ts for the same exp() smoothing):
  //   1. Trackpad pinch — arrives as a wheel event with ctrlKey=true synthesized by macOS.
  //   2. Cmd+scroll — explicit zoom intent on either pointer type.
  //   3. Regular wheel with deltaMode=LINE/PAGE — a classic mouse wheel; users expect zoom.
  //   4. Regular wheel with deltaMode=PIXEL — trackpad 2-finger scroll; users expect PAN.
  // Zoom factor uses Math.exp(-Δ * k) so a single mouse-wheel click and a flurry of trackpad
  // events both land at sensible cumulative zoom. k tuned smaller than Arto's 0.01 because kd's
  // canvas is denser and a 1.1x factor per click was overshooting.
  function onWheel(e: WheelEvent) {
    e.preventDefault()
    cancelCameraAnimation() // direct wheel input owns the camera from this event onward
    const deltaScale = e.deltaMode === 0 ? 1 : e.deltaMode === 1 ? 10 : 20
    const isPinch = e.ctrlKey || e.metaKey
    const isMouseWheel = e.deltaMode !== 0 // LINE/PAGE deltas come from classic mice
    if (isPinch || isMouseWheel) {
      const k = isPinch ? 0.012 : 0.006 // pinch is small-step; mouse wheel ticks are coarser
      zoomAt(e.clientX, e.clientY, Math.exp(-e.deltaY * deltaScale * k))
    } else {
      // Trackpad 2-finger scroll: pan in both axes. Both deltas are in pixel units already.
      // Clamp live so a flick can't scroll the graph entirely off-canvas.
      moveTo({ scale: view.scale, ...clampTranslate(view.tx - e.deltaX, view.ty - e.deltaY) })
    }
  }

  // Pan only after the pointer moves past a small threshold, so a plain click still reaches a
  // node's onClick (capturing the pointer on press would redirect the click to the SVG).
  function onPointerDown(e: PointerEvent) {
    if (e.pointerType === 'touch') {
      pinchPts.set(e.pointerId, { x: e.clientX, y: e.clientY })
      if (pinchPts.size >= 2) {
        // Second finger landed: the gesture is now a zoom, not a pan — and not a click either,
        // so the pan machinery stands down entirely. A third+ finger is tracked but ignored —
        // the zoom keeps following the first two so it can't hijack an in-flight pinch.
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
    cancelCameraAnimation() // grabbing the canvas stops any in-flight coast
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
      // EMA-smooth the instantaneous velocity so one jittery sample doesn't dominate the flick.
      // A clipped axis has hit its hard edge: discard its outward velocity so release cannot queue
      // a no-op coast or pull a short inward reversal back toward the wall.
      const now = performance.now()
      const dt = Math.max(1, now - lastMoveT)
      vx = c.tx === proposedTx ? 0.6 * vx + 0.4 * ((c.tx - previousTx) / dt) : 0
      vy = c.ty === proposedTy ? 0.6 * vy + 0.4 * ((c.ty - previousTy) / dt) : 0
      lastMoveT = now
    }
    lastX = e.clientX
    lastY = e.clientY
  }

  // Coast the canvas after a flick, decaying velocity until it's negligible. Gives the pan a
  // physical "throw it and let it settle" feel instead of stopping dead. clampTranslate arrests
  // outward motion at an edge.
  function startMomentum() {
    // Cap the launch speed so an extreme flick can't fling the canvas across the screen — coasting
    // should feel like a throw, not a loss of control.
    vx = Math.max(-2.5, Math.min(2.5, vx))
    vy = Math.max(-2.5, Math.min(2.5, vy))
    let lastT = performance.now()
    const tick = (now: number) => {
      const dt = Math.min(40, now - lastT)
      lastT = now
      const decay = Math.exp(-dt * 0.008) // ~halve the speed every ~85ms → settles in well under a second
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
      // A pinch finger lifted. If one finger remains, hand it back to the pan path re-anchored at
      // its CURRENT position — without this the leftover finger's first move yanked the canvas by
      // the distance between the two fingers. No momentum: a pinch is not a flick.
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
    // After a drag, only a deliberate flick coasts. 0.4 px/ms ≈ 400 px/s — above an ordinary
    // reposition, so a careful drag stops exactly where released.
    if (wasDragging) {
      if (Math.hypot(vx, vy) > 0.4) startMomentum()
      return
    }
    // Any button may pan, but only the primary one clicks.
    if (e.button === 0) src.onClick(e.target)
  }

  // iOS Safari ignores `touch-action: none` for PINCH: a two-finger gesture is routed to its
  // non-standard `gesture*` events and zooms the whole PAGE, so our pointer-based pinch never gets
  // to zoom the canvas (the reported "pinch zooms the page, not the graph" bug). Prevent those
  // WebKit-only gesture events on the canvas so the page stops hijacking the pinch; the pointer
  // pinch handler then drives the canvas zoom on every platform. Scoped to the svg, NOT a
  // viewport `user-scalable=no` — the latter would also kill accessibility zoom for the drawer/
  // sidebar text. Delegated Solid handlers can't do this (touch/gesture listeners on the root are
  // passive, so preventDefault is a no-op); attach natively, cancelable, on the element itself.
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
