import { cleanup, fireEvent, render } from '../testing'
import dagre from '@dagrejs/dagre'
import { createSignal, createStore, flush } from 'solid-js'
import { afterEach, describe, expect, it, vi } from 'vitest'
import Topology from './Topology'
import { layoutGraphWithOrphans, NODE_HEIGHT, NODE_WIDTH } from '../layout'
import { layoutGraphByCapacity } from '../capacityLayout'
import { projectEdges } from '../relationships'
import type { KEdge, KNode, RelCategory } from '../types'
import { boundingBox, clampPan, fitBox, fitBoxFloored, FIT_PADDING, selectionMaxScale } from '../viewport'

afterEach(() => {
  cleanup()
  vi.restoreAllMocks()
  vi.unstubAllGlobals()
  // The Filters button saves its state, so reset it to closed.
  localStorage.removeItem('kd:filtersOpen')
})

const nodes: KNode[] = [
  { id: '1', kind: 'Deployment', name: 'web', health: 'Healthy' },
  { id: '2', kind: 'Pod', name: 'web-abc', health: 'Degraded' },
  { id: '3', kind: 'Pod', name: 'api-xyz', health: 'Healthy' },
]
const edges: KEdge[] = [{ from: '1', to: '2', type: 'ownerReference' }]

// Shows orphans, which production hides by default, so that most tests see every node.
const base = {
  selectedId: null,
  connected: true,
  relFilter: new Set<RelCategory>(['ownership']),
  showOrphaned: true,
  onSearch: () => {},
  onSelect: () => {},
}
const faded = (c: Element) => c.querySelectorAll('g.node.faded').length
const stubViewport = (width: number, height: number) =>
  vi.spyOn(SVGSVGElement.prototype, 'getBoundingClientRect').mockReturnValue({
    x: 0,
    y: 0,
    left: 0,
    top: 0,
    right: width,
    bottom: height,
    width,
    height,
    toJSON: () => ({}),
  })
const stubToolbarHeight = (height: number) => {
  const elementRect = HTMLElement.prototype.getBoundingClientRect
  return vi.spyOn(HTMLElement.prototype, 'getBoundingClientRect').mockImplementation(function (this: HTMLElement) {
    if (this.classList.contains('topology-toolbar')) {
      return {
        x: 0, y: 0, left: 0, top: 0, right: 0, bottom: height, width: 0, height,
        toJSON: () => ({}),
      }
    }
    return elementRect.call(this)
  })
}
const stubAnimationFrames = () => {
  let now = 0
  let frameId = 0
  const frames = new Map<number, FrameRequestCallback>()
  vi.spyOn(performance, 'now').mockImplementation(() => now)
  vi.spyOn(globalThis, 'requestAnimationFrame').mockImplementation((cb) => {
    const id = ++frameId
    frames.set(id, cb)
    return id
  })
  vi.spyOn(globalThis, 'cancelAnimationFrame').mockImplementation((id) => {
    frames.delete(id)
  })
  return {
    frames,
    setNow(value: number) {
      now = value
    },
    step(elapsed = 16) {
      const entry = frames.entries().next().value as [number, FrameRequestCallback] | undefined
      if (!entry) throw new Error('no animation frame queued')
      frames.delete(entry[0])
      now += elapsed
      entry[1](now)
      flush()
    },
    drain(elapsed = 60, afterStep?: () => void, maxFrames = 20) {
      let count = 0
      while (frames.size > 0 && count < maxFrames) {
        this.step(elapsed)
        afterStep?.()
        count++
      }
      expect(frames.size, `animation did not settle within ${maxFrames} frames`).toBe(0)
    },
  }
}
const openFilters = (c: Element) => {
  ;(c.querySelector('.toolbar-filters-btn') as HTMLButtonElement | null)?.click()
  flush()
}

describe('Topology', () => {
  it('renders one chip per node', () => {
    const { container } = render(() => <Topology nodes={nodes} edges={edges} search="" {...base} />)
    expect(container.querySelectorAll('g.node').length).toBe(3)
    expect(faded(container)).toBe(0)
  })

  it('a ghost selection (deleted resource, drawer banner open) does not fade the canvas', () => {
    const { container } = render(() => <Topology nodes={nodes} edges={edges} search="" {...base} selectedId="gone-uid" />)
    expect(container.querySelectorAll('g.node').length).toBe(3)
    expect(faded(container)).toBe(0)
  })

  it('pinch: two touch pointers scale the canvas by their distance ratio, then hand off to pan', () => {
    stubViewport(1000, 800)
    const { container } = render(() => <Topology nodes={nodes} edges={edges} search="" {...base} />)
    const svg = container.querySelector('svg.topology-svg')!
    const world = () => svg.querySelector(':scope > g')!.getAttribute('transform')!
    const num = (t: string, re: RegExp) => Number(t.match(re)![1])
    const s0 = num(world(), /scale\(([-\d.]+)\)/)
    fireEvent.pointerDown(svg, { pointerId: 1, pointerType: 'touch', clientX: 100, clientY: 100 })
    fireEvent.pointerDown(svg, { pointerId: 2, pointerType: 'touch', clientX: 200, clientY: 100 })
    fireEvent.pointerMove(svg, { pointerId: 2, clientX: 300, clientY: 100 })
    expect(num(world(), /scale\(([-\d.]+)\)/)).toBeCloseTo(s0 * 2, 5)
    fireEvent.pointerUp(svg, { pointerId: 2, pointerType: 'touch' })
    const txAfterPinch = num(world(), /translate\(([-\d.]+)/)
    fireEvent.pointerMove(svg, { pointerId: 1, clientX: 120, clientY: 100 })
    expect(num(world(), /scale\(([-\d.]+)\)/)).toBeCloseTo(s0 * 2, 5)
    expect(num(world(), /translate\(([-\d.]+)/)).toBeCloseTo(txAfterPinch + 20, 5)
  })

  it('wheel zoom cannot shrink a small layout below its fit-all scale', () => {
    stubViewport(1000, 800)
    const { container } = render(() => <Topology nodes={nodes} edges={edges} search="" {...base} />)
    const svg = container.querySelector('svg.topology-svg')!
    const world = () => svg.querySelector(':scope > g')!.getAttribute('transform')!
    const scale = () => Number(world().match(/scale\(([-\d.]+)\)/)![1])

    fireEvent.wheel(svg, { deltaMode: 1, deltaY: 99_999, clientX: 500, clientY: 400 })

    expect(scale()).toBe(1)
  })

  it('wheel zoom uses the toolbar inset when one-card height limits the maximum', () => {
    stubViewport(1000, 300)
    stubToolbarHeight(60)
    const { container } = render(() => <Topology nodes={nodes} edges={edges} search="" {...base} />)
    const svg = container.querySelector('svg.topology-svg')!
    const world = () => svg.querySelector(':scope > g')!.getAttribute('transform')!
    const scale = () => Number(world().match(/scale\(([-\d.]+)\)/)![1])

    fireEvent.wheel(svg, { deltaMode: 1, deltaY: -99_999, clientX: 500, clientY: 150 })

    expect(scale()).toBeCloseTo((300 - 60 - 2 * 60) / NODE_HEIGHT, 5)
  })

  it('pinch zoom cannot grow beyond the one-card fit scale', () => {
    stubViewport(300, 240)
    const { container } = render(() => <Topology nodes={nodes} edges={edges} search="" {...base} />)
    const svg = container.querySelector('svg.topology-svg')!
    const world = () => svg.querySelector(':scope > g')!.getAttribute('transform')!
    const scale = () => Number(world().match(/scale\(([-\d.]+)\)/)![1])

    fireEvent.pointerDown(svg, { pointerId: 1, pointerType: 'touch', clientX: 0, clientY: 100 })
    fireEvent.pointerDown(svg, { pointerId: 2, pointerType: 'touch', clientX: 100, clientY: 100 })
    fireEvent.pointerMove(svg, { pointerId: 2, clientX: 1100, clientY: 100 })

    expect(scale()).toBeCloseTo((300 - 2 * 60) / NODE_WIDTH, 5)
  })

  it('pinch zoom cannot shrink a small layout below its fit-all scale', () => {
    stubViewport(1000, 800)
    const { container } = render(() => <Topology nodes={nodes} edges={edges} search="" {...base} />)
    const svg = container.querySelector('svg.topology-svg')!
    const world = () => svg.querySelector(':scope > g')!.getAttribute('transform')!
    const scale = () => Number(world().match(/scale\(([-\d.]+)\)/)![1])

    fireEvent.pointerDown(svg, { pointerId: 1, pointerType: 'touch', clientX: 0, clientY: 100 })
    fireEvent.pointerDown(svg, { pointerId: 2, pointerType: 'touch', clientX: 1000, clientY: 100 })
    fireEvent.pointerMove(svg, { pointerId: 2, clientX: 1, clientY: 100 })

    expect(scale()).toBe(1)
  })

  it('wheel zoom clamps against the new scale', () => {
    const view = { width: 300, height: 240 }
    stubViewport(view.width, view.height)
    const { container } = render(() => <Topology nodes={nodes} edges={edges} search="" {...base} />)
    const svg = container.querySelector('svg.topology-svg')!
    const world = () => svg.querySelector(':scope > g')!.getAttribute('transform')!
    const num = (t: string, re: RegExp) => Number(t.match(re)![1])

    fireEvent.wheel(svg, { deltaMode: 0, deltaX: 99_999, deltaY: 99_999 })
    const before = world()
    const s0 = num(before, /scale\(([-\d.]+)\)/)
    const tx0 = num(before, /translate\(([-\d.]+)/)
    const ty0 = num(before, /translate\([-\d.]+,([-\d.]+)/)
    expect(tx0).toBeLessThan(0)
    expect(ty0).toBeLessThan(0)

    fireEvent.wheel(svg, { deltaMode: 1, deltaY: 1, clientX: 0, clientY: 0 })
    const after = world()
    const s1 = num(after, /scale\(([-\d.]+)\)/)
    const contentWidth = (view.width - 60 - tx0) * (s1 / s0)
    const contentHeight = (view.height - 60 - ty0) * (s1 / s0)
    expect(num(after, /translate\(([-\d.]+)/)).toBeCloseTo(view.width - 60 - contentWidth, 5)
    expect(num(after, /translate\([-\d.]+,([-\d.]+)/)).toBeCloseTo(view.height - 60 - contentHeight, 5)
  })

  it('pinch zoom clamps against the new scale', () => {
    const view = { width: 300, height: 240 }
    stubViewport(view.width, view.height)
    const { container } = render(() => <Topology nodes={nodes} edges={edges} search="" {...base} />)
    const svg = container.querySelector('svg.topology-svg')!
    const world = () => svg.querySelector(':scope > g')!.getAttribute('transform')!
    const num = (t: string, re: RegExp) => Number(t.match(re)![1])

    fireEvent.wheel(svg, { deltaMode: 0, deltaX: 99_999, deltaY: 99_999 })
    const before = world()
    const s0 = num(before, /scale\(([-\d.]+)\)/)
    const tx0 = num(before, /translate\(([-\d.]+)/)
    const ty0 = num(before, /translate\([-\d.]+,([-\d.]+)/)
    expect(tx0).toBeLessThan(0)
    expect(ty0).toBeLessThan(0)

    fireEvent.pointerDown(svg, { pointerId: 1, pointerType: 'touch', clientX: -100, clientY: 100 })
    fireEvent.pointerDown(svg, { pointerId: 2, pointerType: 'touch', clientX: 100, clientY: 100 })
    fireEvent.pointerMove(svg, { pointerId: 2, clientX: 80, clientY: 100 })
    const after = world()
    const s1 = num(after, /scale\(([-\d.]+)\)/)
    const contentWidth = (view.width - 60 - tx0) * (s1 / s0)
    const contentHeight = (view.height - 60 - ty0) * (s1 / s0)
    expect(num(after, /translate\(([-\d.]+)/)).toBeCloseTo(view.width - 60 - contentWidth, 5)
    expect(num(after, /translate\([-\d.]+,([-\d.]+)/)).toBeCloseTo(view.height - 60 - contentHeight, 5)
  })

  it('keeps an inset-aligned floored rest state through pan, zoom, and resize clamps', async () => {
    stubViewport(300, 240)
    stubToolbarHeight(64)
    let notifyResize = () => {}
    class TestResizeObserver {
      constructor(cb: ResizeObserverCallback) {
        notifyResize = () => cb([], this as unknown as ResizeObserver)
      }
      observe() {}
      unobserve() {}
      disconnect() {}
    }
    vi.stubGlobal('ResizeObserver', TestResizeObserver)
    let frameId = 0
    const frames = new Map<number, FrameRequestCallback>()
    vi.spyOn(globalThis, 'requestAnimationFrame').mockImplementation((cb) => {
      const id = ++frameId
      frames.set(id, cb)
      return id
    })
    vi.spyOn(globalThis, 'cancelAnimationFrame').mockImplementation((id) => {
      frames.delete(id)
    })
    const { container } = render(() => (
      <Topology nodes={nodes} edges={edges} search="" {...base} scope="init" />
    ))
    const svg = container.querySelector('svg.topology-svg')!
    const world = () => svg.querySelector(':scope > g')!.getAttribute('transform')!
    const num = (t: string, re: RegExp) => Number(t.match(re)![1])
    const ty = () => Number(world().match(/translate\([-\d.]+,([-\d.]+)/)![1])
    const displayEdges = projectEdges(edges, base.relFilter)
    const connectedIds = new Set(displayEdges.flatMap((edge) => [edge.from, edge.to]))
    const fixtureLayout = layoutGraphWithOrphans(
      nodes.filter((node) => connectedIds.has(node.id)),
      nodes.filter((node) => !connectedIds.has(node.id)),
      displayEdges,
    )

    // The first fit already rests on the bound.
    await Promise.resolve()
    const initial = world()
    expect(ty()).toBe(124)
    fireEvent.wheel(svg, { deltaMode: 0, deltaY: -99_999 })
    expect(world()).toBe(initial)
    expect(ty()).toBe(124)
    fireEvent.wheel(svg, { deltaMode: 0, deltaX: 100 })
    expect(ty()).toBe(124)
    const beforeZoom = world()
    fireEvent.wheel(svg, { deltaMode: 1, deltaY: -1, clientX: 150, clientY: 64 })
    const zoomed = world()
    const zoomedScale = num(zoomed, /scale\(([-\d.]+)\)/)
    const expectedZoom = clampPan(
      150 - ((150 - num(beforeZoom, /translate\(([-\d.]+)/)) / num(beforeZoom, /scale\(([-\d.]+)\)/)) * zoomedScale,
      64 - ((64 - num(beforeZoom, /translate\([-\d.]+,([-\d.]+)/)) / num(beforeZoom, /scale\(([-\d.]+)\)/)) * zoomedScale,
      { width: fixtureLayout.width * zoomedScale, height: fixtureLayout.height * zoomedScale },
      { width: 300, height: 240, topInset: 64 },
    )
    const zoomedTy = ty()
    expect(num(zoomed, /translate\(([-\d.]+)/)).toBeCloseTo(expectedZoom.tx, 5)
    expect(zoomedTy).toBeCloseTo(expectedZoom.ty, 5)

    frames.clear()
    notifyResize()
    expect(frames.size).toBe(1)
    const resizeFrames = [...frames.values()]
    frames.clear()
    for (const cb of resizeFrames) cb(16)
    expect(ty()).toBe(zoomedTy)
  })

  it('keeps every frame of an edge fit inside the pan bound', () => {
    const view = { width: 800, height: 500, topInset: 64 }
    stubViewport(view.width, view.height)
    stubToolbarHeight(view.topInset)
    const animation = stubAnimationFrames()
    const chainNodes: KNode[] = Array.from({ length: 7 }, (_, i) => ({
      id: `chain-${i}`,
      kind: i === 0 ? 'Deployment' : i === 1 ? 'ReplicaSet' : 'Pod',
      name: `workload-${i}`,
      health: i === 6 ? 'Degraded' : 'Healthy',
    }))
    const chainEdges: KEdge[] = Array.from({ length: 6 }, (_, i) => ({
      from: `chain-${i}`,
      to: `chain-${i + 1}`,
      type: 'ownerReference',
    }))
    const fixtureLayout = layoutGraphWithOrphans(chainNodes, [], chainEdges)
    const [healthFilter, setHealthFilter] = createSignal<'Degraded' | undefined>()
    const { container } = render(() => (
      <Topology
        nodes={chainNodes}
        edges={chainEdges}
        search=""
        {...base}
        healthFilter={healthFilter()}
        onHealthFilter={() => {}}
      />
    ))
    const svg = container.querySelector('svg.topology-svg')!
    const world = () => svg.querySelector(':scope > g')!.getAttribute('transform')!
    const num = (t: string, re: RegExp) => Number(t.match(re)![1])
    animation.frames.clear()

    setHealthFilter('Degraded')
    flush()
    expect(animation.frames.size).toBe(1)
    animation.step()
    expect(animation.frames.size).toBe(1)

    animation.drain(60, () => {
      const transform = world()
      const s = num(transform, /scale\(([-\d.]+)\)/)
      const actual = {
        tx: num(transform, /translate\(([-\d.]+)/),
        ty: num(transform, /translate\([-\d.]+,([-\d.]+)/),
      }
      const bounded = clampPan(
        actual.tx,
        actual.ty,
        { width: fixtureLayout.width * s, height: fixtureLayout.height * s },
        view,
      )
      expect(actual.tx).toBeCloseTo(bounded.tx, 5)
      expect(actual.ty).toBeCloseTo(bounded.ty, 5)
    })
  })

  it('centres a filter fit at its breathed scale before applying the layout bound', () => {
    const view = { width: 1000, height: 800, topInset: 64 }
    stubViewport(view.width, view.height)
    stubToolbarHeight(view.topInset)
    const animation = stubAnimationFrames()
    const chainNodes: KNode[] = Array.from({ length: 7 }, (_, i) => ({
      id: `filter-${i}`,
      kind: i === 0 ? 'Deployment' : i === 1 ? 'ReplicaSet' : 'Pod',
      name: `workload-${i}`,
      health: i === 3 ? 'Degraded' : 'Healthy',
    }))
    const chainEdges: KEdge[] = Array.from({ length: 6 }, (_, i) => ({
      from: `filter-${i}`,
      to: `filter-${i + 1}`,
      type: 'ownerReference',
    }))
    const fixtureLayout = layoutGraphWithOrphans(chainNodes, [], chainEdges)
    const [healthFilter, setHealthFilter] = createSignal<'Degraded' | undefined>()
    const { container } = render(() => (
      <Topology
        nodes={chainNodes}
        edges={chainEdges}
        search=""
        {...base}
        healthFilter={healthFilter()}
        onHealthFilter={() => {}}
      />
    ))
    const svg = container.querySelector('svg.topology-svg')!
    const world = () => svg.querySelector(':scope > g')!.getAttribute('transform')!
    const num = (t: string, re: RegExp) => Number(t.match(re)![1])
    animation.frames.clear()

    setHealthFilter('Degraded')
    flush()
    animation.step()
    animation.drain()

    const match = fixtureLayout.nodes.find((node) => node.id === 'filter-3')!
    const bounds = boundingBox([match])
    const target = fitBox(bounds, view, 1.4, FIT_PADDING, 0.92)
    const expected = clampPan(
      target.tx,
      target.ty,
      { width: fixtureLayout.width * target.scale, height: fixtureLayout.height * target.scale },
      view,
    )
    const actual = world()
    expect(num(actual, /scale\(([-\d.]+)\)/)).toBeCloseTo(target.scale, 5)
    expect(num(actual, /translate\(([-\d.]+)/)).toBeCloseTo(expected.tx, 5)
    expect(num(actual, /translate\([-\d.]+,([-\d.]+)/)).toBeCloseTo(expected.ty, 5)
  })

  it('bounds a bottom-edge selection fit while keeping the selected card visible', () => {
    const view = { width: 800, height: 500, topInset: 64 }
    stubViewport(view.width, view.height)
    stubToolbarHeight(view.topInset)
    vi.spyOn(HTMLElement.prototype, 'clientWidth', 'get').mockImplementation(function (this: HTMLElement) {
      return this.classList.contains('main') ? 1000 : 0
    })
    const animation = stubAnimationFrames()
    const chainNodes: KNode[] = Array.from({ length: 7 }, (_, i) => ({
      id: `edge-${i}`,
      kind: i === 0 ? 'Deployment' : i === 1 ? 'ReplicaSet' : 'Pod',
      name: `workload-${i}`,
      health: 'Healthy',
    }))
    const chainEdges: KEdge[] = Array.from({ length: 6 }, (_, i) => ({
      from: `edge-${i}`,
      to: `edge-${i + 1}`,
      type: 'ownerReference',
    }))
    const fixtureLayout = layoutGraphWithOrphans(chainNodes, [], chainEdges)
    const [selectedId, setSelectedId] = createSignal<string | null>(null)
    const { container } = render(() => (
      <Topology
        nodes={chainNodes}
        edges={chainEdges}
        search=""
        {...base}
        selectedId={selectedId()}
      />
    ))
    const svg = container.querySelector('svg.topology-svg')!
    const world = () => svg.querySelector(':scope > g')!.getAttribute('transform')!
    const num = (t: string, re: RegExp) => Number(t.match(re)![1])
    animation.frames.clear()

    setSelectedId('edge-6')
    flush()
    animation.step()
    animation.drain()

    const transform = world()
    const s = num(transform, /scale\(([-\d.]+)\)/)
    const actual = {
      tx: num(transform, /translate\(([-\d.]+)/),
      ty: num(transform, /translate\([-\d.]+,([-\d.]+)/),
    }
    const bounded = clampPan(
      actual.tx,
      actual.ty,
      { width: fixtureLayout.width * s, height: fixtureLayout.height * s },
      view,
    )
    expect(actual.tx).toBeCloseTo(bounded.tx, 5)
    expect(actual.ty).toBeCloseTo(bounded.ty, 5)

    const selected = fixtureLayout.nodes.find((node) => node.id === 'edge-6')!
    expect((selected.x - selected.width / 2) * s + actual.tx).toBeGreaterThanOrEqual(0)
    expect((selected.x + selected.width / 2) * s + actual.tx).toBeLessThanOrEqual(view.width)
    expect((selected.y - selected.height / 2) * s + actual.ty).toBeGreaterThanOrEqual(view.topInset)
    expect((selected.y + selected.height / 2) * s + actual.ty).toBeLessThanOrEqual(view.height)
  })

  it('frames the Kind view when a shared link opens it with a selection', () => {
    stubViewport(1000, 500)
    const world = (linked: string | null) => {
      const [graph, setGraph] = createSignal<{ nodes: KNode[]; selectedId: string | null }>({ nodes: [], selectedId: null })
      const { container } = render(() => (
        <Topology nodes={graph().nodes} edges={[]} search="" {...base} groupBy="kind" selectedId={graph().selectedId} />
      ))
      setGraph({ nodes, selectedId: linked })
      flush()
      return container.querySelector('.topology-svg > g')!.getAttribute('transform')
    }
    expect(world(nodes[0].id)).toBe(world(null))
  })

  it('lets the first selection fit finish across separate drawer and toolbar resize batches', () => {
    let viewWidth = 1000
    const viewHeight = 500
    let toolbarHeight = 64
    vi.spyOn(SVGSVGElement.prototype, 'getBoundingClientRect').mockImplementation(() => ({
      x: 0,
      y: 0,
      left: 0,
      top: 0,
      right: viewWidth,
      bottom: viewHeight,
      width: viewWidth,
      height: viewHeight,
      toJSON: () => ({}),
    }))
    const elementRect = HTMLElement.prototype.getBoundingClientRect
    vi.spyOn(HTMLElement.prototype, 'getBoundingClientRect').mockImplementation(function (this: HTMLElement) {
      if (this.classList.contains('topology-toolbar')) {
        return {
          x: 0,
          y: 0,
          left: 0,
          top: 0,
          right: viewWidth,
          bottom: toolbarHeight,
          width: viewWidth,
          height: toolbarHeight,
          toJSON: () => ({}),
        }
      }
      return elementRect.call(this)
    })
    vi.spyOn(HTMLElement.prototype, 'clientWidth', 'get').mockImplementation(function (this: HTMLElement) {
      return this.classList.contains('main') ? 1000 : 0
    })
    let notifyResize = () => {}
    class TestResizeObserver {
      constructor(cb: ResizeObserverCallback) {
        notifyResize = () => cb([], this as unknown as ResizeObserver)
      }
      observe() {}
      unobserve() {}
      disconnect() {}
    }
    vi.stubGlobal('ResizeObserver', TestResizeObserver)
    const animation = stubAnimationFrames()
    const chainNodes: KNode[] = Array.from({ length: 7 }, (_, i) => ({
      id: `first-resize-${i}`,
      kind: i === 0 ? 'Deployment' : i === 1 ? 'ReplicaSet' : 'Pod',
      name: `workload-${i}`,
      health: 'Healthy',
    }))
    const chainEdges: KEdge[] = Array.from({ length: 6 }, (_, i) => ({
      from: `first-resize-${i}`,
      to: `first-resize-${i + 1}`,
      type: 'ownerReference',
    }))
    const fixtureLayout = layoutGraphWithOrphans(chainNodes, [], chainEdges)
    const [selectedId, setSelectedId] = createSignal<string | null>(null)
    const { container } = render(() => (
      <main class="main">
        <Topology
          nodes={chainNodes}
          edges={chainEdges}
          search=""
          {...base}
          selectedId={selectedId()}
        />
      </main>
    ))
    const svg = container.querySelector('svg.topology-svg')!
    const world = () => svg.querySelector(':scope > g')!.getAttribute('transform')!
    const num = (t: string, re: RegExp) => Number(t.match(re)![1])
    animation.frames.clear()

    setSelectedId('first-resize-6')
    flush()
    animation.step() // the fit sees the full width and waits for the drawer
    expect(animation.frames.size).toBe(0)

    viewWidth = 474
    notifyResize()
    animation.step() // the drawer resize starts the fit
    animation.step(16)

    toolbarHeight = 80
    notifyResize()
    animation.step(16) // the next frame of the fit, then the toolbar resize
    animation.step(16)
    animation.drain()

    const selected = fixtureLayout.nodes.find((node) => node.id === 'first-resize-6')!
    const related = fixtureLayout.nodes.filter((node) =>
      node.id === 'first-resize-5' || node.id === 'first-resize-6')
    const bounds = boundingBox(related)
    const target = fitBoxFloored(
      bounds,
      { width: viewWidth, height: viewHeight, topInset: 64 },
      {
        minScale: 0.55,
        maxScale: selectionMaxScale(bounds.width, bounds.height),
        focus: { x: selected.x, y: selected.y },
      },
    )
    const expected = clampPan(
      target.tx,
      target.ty,
      { width: fixtureLayout.width * target.scale, height: fixtureLayout.height * target.scale },
      { width: viewWidth, height: viewHeight, topInset: toolbarHeight },
    )
    const actual = world()
    expect(num(actual, /scale\(([-\d.]+)\)/)).toBeCloseTo(target.scale, 5)
    expect(num(actual, /translate\(([-\d.]+)/)).toBeCloseTo(expected.tx, 5)
    expect(num(actual, /translate\([-\d.]+,([-\d.]+)/)).toBeCloseTo(expected.ty, 5)
  })

  it('frames a selection that was folded behind a pill', () => {
    stubViewport(1000, 500)
    const animation = stubAnimationFrames()
    const owner: KNode = { id: 'rs', kind: 'ReplicaSet', name: 'web', health: 'Healthy' }
    const pods: KNode[] = Array.from({ length: 12 }, (_, i) => ({
      id: `pod-${i}`, kind: 'Pod', name: `web-${String(i).padStart(2, '0')}`, health: 'Healthy',
    }))
    const edges: KEdge[] = pods.map((p) => ({ from: 'rs', to: p.id, type: 'ownerReference' }))
    const [selectedId, setSelectedId] = createSignal<string | null>(null)
    const { container } = render(() => (
      <Topology nodes={[owner, ...pods]} edges={edges} search="" {...base} selectedId={selectedId()} />
    ))
    const world = () => container.querySelector('.topology-svg > g')!.getAttribute('transform')
    const select = (id: string | null) => {
      setSelectedId(id)
      flush()
      animation.drain()
      return world()
    }
    const cards = container.querySelectorAll('g.node').length
    const whenFolded = select('pod-5')
    expect(container.querySelectorAll('g.node').length).toBeGreaterThan(cards)
    select(null)
    select('rs')
    expect(select('pod-5')).toBe(whenFolded)
  })

  it.each([
    ['a namespace switch', { scope: 'ctx/a' }, { scope: 'ctx/b' }],
    ['a reset to the default grouping', { groupBy: 'kind' as const }, { groupBy: 'relationship' as const }],
  ])('fits the whole graph after %s that also clears the selection', (_, before, after) => {
    stubViewport(1000, 500)
    const animation = stubAnimationFrames()
    type View = { nodes: KNode[]; selectedId: string | null; scope?: string; groupBy?: 'kind' | 'relationship' }
    const open = (first: View) => {
      const [view, setView] = createSignal<View>({ ...first, nodes: [] })
      const { container } = render(() => <Topology edges={edges} search="" {...base} {...view()} />)
      return (next: View) => {
        setView(next)
        flush()
        animation.drain()
        return container.querySelector('.topology-svg > g')!.getAttribute('transform')
      }
    }
    const show = open({ nodes, selectedId: null, ...before })
    show({ nodes, selectedId: null, ...before })
    const selected = show({ nodes, selectedId: nodes[1].id, ...before })
    // As in App: a new namespace empties the graph first, and the snapshot then clears the selection.
    if ('scope' in after) show({ nodes: [], selectedId: nodes[1].id, ...after })
    const cleared = show({ nodes, selectedId: null, ...after })

    expect(cleared).not.toBe(selected)
    expect(cleared).toBe(open({ nodes, selectedId: null, ...after })({ nodes, selectedId: null, ...after }))
  })

  it('leaves a legal camera unchanged on layout shrink and re-clamps an illegal one', () => {
    const view = { width: 800, height: 500, topInset: 64 }
    stubViewport(view.width, view.height)
    stubToolbarHeight(view.topInset)
    const chainNodes: KNode[] = Array.from({ length: 7 }, (_, i) => ({
      id: `shrink-${i}`,
      kind: i === 0 ? 'Deployment' : i === 1 ? 'ReplicaSet' : 'Pod',
      name: `workload-${i}`,
      health: 'Healthy',
    }))
    const chainEdges: KEdge[] = Array.from({ length: 6 }, (_, i) => ({
      from: `shrink-${i}`,
      to: `shrink-${i + 1}`,
      type: 'ownerReference',
    }))
    const [count, setCount] = createSignal(7)
    const { container } = render(() => (
      <Topology
        nodes={chainNodes.slice(0, count())}
        edges={chainEdges.slice(0, Math.max(0, count() - 1))}
        search=""
        {...base}
      />
    ))
    const svg = container.querySelector('svg.topology-svg')!
    const world = () => svg.querySelector(':scope > g')!.getAttribute('transform')!
    const num = (t: string, re: RegExp) => Number(t.match(re)![1])

    fireEvent.wheel(svg, { deltaMode: 0, deltaX: -99_999, deltaY: -99_999 })
    const legal = world()
    setCount(2)
    flush()
    expect(world()).toBe(legal)

    setCount(7)
    flush()
    fireEvent.wheel(svg, { deltaMode: 0, deltaX: 99_999, deltaY: 99_999 })
    const beforeShrink = world()
    const scaleBeforeShrink = num(beforeShrink, /scale\(([-\d.]+)\)/)
    const expectedLayout = layoutGraphWithOrphans(chainNodes.slice(0, 2), [], chainEdges.slice(0, 1))
    const expected = clampPan(
      num(beforeShrink, /translate\(([-\d.]+)/),
      num(beforeShrink, /translate\([-\d.]+,([-\d.]+)/),
      { width: expectedLayout.width * scaleBeforeShrink, height: expectedLayout.height * scaleBeforeShrink },
      view,
    )

    setCount(2)
    flush()
    const afterShrink = world()
    expect(num(afterShrink, /scale\(([-\d.]+)\)/)).toBe(scaleBeforeShrink)
    expect(num(afterShrink, /translate\(([-\d.]+)/)).toBeCloseTo(expected.tx, 5)
    expect(num(afterShrink, /translate\([-\d.]+,([-\d.]+)/)).toBeCloseTo(expected.ty, 5)
  })

  it('re-clamps a resize while a resource is selected', () => {
    let viewWidth = 800
    const view = { height: 500, topInset: 64 }
    vi.spyOn(SVGSVGElement.prototype, 'getBoundingClientRect').mockImplementation(() => ({
      x: 0,
      y: 0,
      left: 0,
      top: 0,
      right: viewWidth,
      bottom: view.height,
      width: viewWidth,
      height: view.height,
      toJSON: () => ({}),
    }))
    stubToolbarHeight(view.topInset)
    let notifyResize = () => {}
    class TestResizeObserver {
      constructor(cb: ResizeObserverCallback) {
        notifyResize = () => cb([], this as unknown as ResizeObserver)
      }
      observe() {}
      unobserve() {}
      disconnect() {}
    }
    vi.stubGlobal('ResizeObserver', TestResizeObserver)
    const animation = stubAnimationFrames()
    const chainNodes: KNode[] = Array.from({ length: 7 }, (_, i) => ({
      id: `resize-${i}`,
      kind: i === 0 ? 'Deployment' : i === 1 ? 'ReplicaSet' : 'Pod',
      name: `workload-${i}`,
      health: 'Healthy',
    }))
    const chainEdges: KEdge[] = Array.from({ length: 6 }, (_, i) => ({
      from: `resize-${i}`,
      to: `resize-${i + 1}`,
      type: 'ownerReference',
    }))
    const fixtureLayout = layoutGraphWithOrphans(chainNodes, [], chainEdges)
    const { container } = render(() => (
      <Topology
        nodes={chainNodes}
        edges={chainEdges}
        search=""
        {...base}
        selectedId="resize-6"
      />
    ))
    const svg = container.querySelector('svg.topology-svg')!
    const world = () => svg.querySelector(':scope > g')!.getAttribute('transform')!
    const num = (t: string, re: RegExp) => Number(t.match(re)![1])
    animation.frames.clear()
    fireEvent.wheel(svg, { deltaMode: 0, deltaX: 99_999, deltaY: 99_999 })
    const beforeResize = world()
    const s = num(beforeResize, /scale\(([-\d.]+)\)/)

    viewWidth = 1000
    notifyResize()
    animation.step()

    const expected = clampPan(
      num(beforeResize, /translate\(([-\d.]+)/),
      num(beforeResize, /translate\([-\d.]+,([-\d.]+)/),
      { width: fixtureLayout.width * s, height: fixtureLayout.height * s },
      { width: viewWidth, height: view.height, topInset: view.topInset },
    )
    const afterResize = world()
    expect(num(afterResize, /scale\(([-\d.]+)\)/)).toBe(s)
    expect(num(afterResize, /translate\(([-\d.]+)/)).toBeCloseTo(expected.tx, 5)
    expect(num(afterResize, /translate\([-\d.]+,([-\d.]+)/)).toBeCloseTo(expected.ty, 5)
  })

  it('observes toolbar height changes and re-clamps the camera below the new inset', () => {
    const view = { width: 800, height: 500 }
    stubViewport(view.width, view.height)
    let toolbarHeight = 64
    const elementRect = HTMLElement.prototype.getBoundingClientRect
    vi.spyOn(HTMLElement.prototype, 'getBoundingClientRect').mockImplementation(function (this: HTMLElement) {
      if (this.classList.contains('topology-toolbar')) {
        return {
          x: 0,
          y: 0,
          left: 0,
          top: 0,
          right: view.width,
          bottom: toolbarHeight,
          width: view.width,
          height: toolbarHeight,
          toJSON: () => ({}),
        }
      }
      return elementRect.call(this)
    })
    let notifyResize = () => {}
    const observed: Element[] = []
    class TestResizeObserver {
      constructor(cb: ResizeObserverCallback) {
        notifyResize = () => cb([], this as unknown as ResizeObserver)
      }
      observe(target: Element) {
        observed.push(target)
      }
      unobserve() {}
      disconnect() {}
    }
    vi.stubGlobal('ResizeObserver', TestResizeObserver)
    const animation = stubAnimationFrames()
    const chainNodes: KNode[] = Array.from({ length: 7 }, (_, i) => ({
      id: `toolbar-${i}`,
      kind: i === 0 ? 'Deployment' : i === 1 ? 'ReplicaSet' : 'Pod',
      name: `workload-${i}`,
      health: 'Healthy',
    }))
    const chainEdges: KEdge[] = Array.from({ length: 6 }, (_, i) => ({
      from: `toolbar-${i}`,
      to: `toolbar-${i + 1}`,
      type: 'ownerReference',
    }))
    const { container } = render(() => (
      <Topology nodes={chainNodes} edges={chainEdges} search="" {...base} />
    ))
    const svg = container.querySelector('svg.topology-svg')!
    const toolbar = container.querySelector('.topology-toolbar')!
    const world = () => svg.querySelector(':scope > g')!.getAttribute('transform')!
    const ty = () => Number(world().match(/translate\([-\d.]+,([-\d.]+)/)![1])
    animation.frames.clear()

    expect(observed).toContain(svg)
    expect(observed).toContain(toolbar)
    fireEvent.wheel(svg, { deltaMode: 0, deltaX: -99_999, deltaY: 99_999 })
    expect(ty()).toBe(64 + 60)

    toolbarHeight = 100
    notifyResize()
    animation.step()
    expect(ty()).toBe(100 + 60)
  })

  it('keeps a small graph fully inside the viewport while zooming', () => {
    const view = { width: 2000, height: 1200 }
    const topInset = 64
    stubViewport(view.width, view.height)
    stubToolbarHeight(topInset)
    const displayEdges = projectEdges(edges, base.relFilter)
    const connectedIds = new Set(displayEdges.flatMap((edge) => [edge.from, edge.to]))
    const fixtureLayout = layoutGraphWithOrphans(
      nodes.filter((node) => connectedIds.has(node.id)),
      nodes.filter((node) => !connectedIds.has(node.id)),
      displayEdges,
    )
    const { container } = render(() => <Topology nodes={nodes} edges={edges} search="" {...base} />)
    const svg = container.querySelector('svg.topology-svg')!
    const world = () => svg.querySelector(':scope > g')!.getAttribute('transform')!
    const num = (t: string, re: RegExp) => Number(t.match(re)![1])

    fireEvent.wheel(svg, { deltaMode: 0, deltaX: -99_999, deltaY: -99_999 })
    const before = world()
    const beforeTx = num(before, /translate\(([-\d.]+)/)
    expect(beforeTx).toBeGreaterThanOrEqual(0)

    fireEvent.wheel(svg, { deltaMode: 1, deltaY: -1, clientX: 0, clientY: 0 })
    const after = world()
    const afterScale = num(after, /scale\(([-\d.]+)\)/)
    const afterTx = num(after, /translate\(([-\d.]+)/)
    const afterTy = num(after, /translate\([-\d.]+,([-\d.]+)/)
    expect(afterScale).toBeGreaterThan(num(before, /scale\(([-\d.]+)\)/))
    expect(afterTx).toBeGreaterThanOrEqual(0)
    expect(afterTx).toBeLessThan(beforeTx)
    expect(afterTx + fixtureLayout.width * afterScale).toBeLessThanOrEqual(view.width)
    expect(afterTy).toBeGreaterThanOrEqual(topInset)
    expect(afterTy + fixtureLayout.height * afterScale).toBeLessThanOrEqual(view.height)
  })

  it('stops an over-drag at the bound without moving after release', () => {
    stubViewport(2000, 1200)
    stubToolbarHeight(64)
    const animation = stubAnimationFrames()

    const { container } = render(() => <Topology nodes={nodes} edges={edges} search="" {...base} />)
    const svg = container.querySelector('svg.topology-svg')!
    const world = () => svg.querySelector(':scope > g')!.getAttribute('transform')!
    const ty = () => Number(world().match(/translate\([-\d.]+,([-\d.]+)/)![1])
    animation.frames.clear()

    fireEvent.pointerDown(svg, { pointerId: 1, pointerType: 'mouse', clientX: 100, clientY: 100 })
    animation.setNow(16)
    fireEvent.pointerMove(svg, { pointerId: 1, clientX: 100, clientY: -9900 })
    expect(ty()).toBe(124)
    const released = world()
    fireEvent.pointerUp(svg, { pointerId: 1, pointerType: 'mouse', clientX: 100, clientY: -9900 })

    expect(animation.frames.size).toBe(0)
    expect(world()).toBe(released)
  })

  it('moves inward immediately after an over-drag without retaining outward momentum', () => {
    stubViewport(2000, 1200)
    stubToolbarHeight(64)
    const animation = stubAnimationFrames()

    const { container } = render(() => <Topology nodes={nodes} edges={edges} search="" {...base} />)
    const svg = container.querySelector('svg.topology-svg')!
    const world = () => svg.querySelector(':scope > g')!.getAttribute('transform')!
    const ty = () => Number(world().match(/translate\([-\d.]+,([-\d.]+)/)![1])

    fireEvent.pointerDown(svg, { pointerId: 1, pointerType: 'mouse', clientX: 100, clientY: 100 })
    animation.setNow(16)
    fireEvent.pointerMove(svg, { pointerId: 1, clientX: 100, clientY: -9900 })
    expect(ty()).toBe(124)

    animation.setNow(32)
    fireEvent.pointerMove(svg, { pointerId: 1, clientX: 100, clientY: -9890 })
    expect(ty()).toBe(134)
    const released = world()
    fireEvent.pointerUp(svg, { pointerId: 1, pointerType: 'mouse', clientX: 100, clientY: -9890 })

    expect(animation.frames.size).toBe(0)
    expect(world()).toBe(released)
  })

  it('keeps inward momentum after reversing from a covered bound', () => {
    const view = { width: 300, height: 240 }
    stubViewport(view.width, view.height)
    const animation = stubAnimationFrames()

    const { container } = render(() => <Topology nodes={nodes} edges={edges} search="" {...base} />)
    const svg = container.querySelector('svg.topology-svg')!
    const world = () => svg.querySelector(':scope > g')!.getAttribute('transform')!
    const num = (t: string, re: RegExp) => Number(t.match(re)![1])

    fireEvent.pointerDown(svg, { pointerId: 1, pointerType: 'mouse', clientX: 0, clientY: 0 })
    animation.setNow(1000)
    fireEvent.pointerMove(svg, { pointerId: 1, clientX: 1000, clientY: 0 })
    animation.setNow(1001)
    fireEvent.pointerMove(svg, { pointerId: 1, clientX: 900, clientY: 0 })
    fireEvent.pointerUp(svg, { pointerId: 1, pointerType: 'mouse', clientX: 900, clientY: 0 })

    expect(animation.frames.size).toBe(1)
    animation.step()
    expect(animation.frames.size).toBe(1)
    animation.step()
    expect(num(world(), /translate\(([-\d.]+)/)).toBeLessThan(60)

    for (let i = 0; animation.frames.size > 0 && i < 200; i++) animation.step()
    expect(animation.frames.size).toBe(0)
    const settledTx = num(world(), /translate\(([-\d.]+)/)
    fireEvent.wheel(svg, { deltaMode: 0, deltaX: 99_999, deltaY: 0 })
    const lowerTx = num(world(), /translate\(([-\d.]+)/)
    expect(settledTx).toBeGreaterThanOrEqual(lowerTx)
    expect(settledTx).toBeLessThanOrEqual(60)
  })

  it('cancels active momentum before applying clamped wheel zoom', () => {
    const view = { width: 300, height: 240 }
    stubViewport(view.width, view.height)
    let now = 0
    vi.spyOn(performance, 'now').mockImplementation(() => now)
    let frameId = 0
    const frames = new Map<number, FrameRequestCallback>()
    vi.spyOn(globalThis, 'requestAnimationFrame').mockImplementation((cb) => {
      const id = ++frameId
      frames.set(id, cb)
      return id
    })
    vi.spyOn(globalThis, 'cancelAnimationFrame').mockImplementation((id) => {
      frames.delete(id)
    })

    const { container } = render(() => <Topology nodes={nodes} edges={edges} search="" {...base} />)
    const svg = container.querySelector('svg.topology-svg')!
    const world = () => svg.querySelector(':scope > g')!.getAttribute('transform')!
    const num = (t: string, re: RegExp) => Number(t.match(re)![1])

    fireEvent.pointerDown(svg, { pointerId: 1, pointerType: 'mouse', clientX: 100, clientY: 0 })
    now = 1
    fireEvent.pointerMove(svg, { pointerId: 1, clientX: 0, clientY: 0 })
    fireEvent.pointerUp(svg, { pointerId: 1, pointerType: 'mouse', clientX: 0, clientY: 0 })
    expect(frames.size).toBe(1)
    expect(num(world(), /translate\(([-\d.]+)/)).toBeLessThan(60)

    const scaleBeforeZoom = num(world(), /scale\(([-\d.]+)\)/)
    fireEvent.wheel(svg, { deltaMode: 1, deltaY: 1, clientX: 0, clientY: 0 })
    expect(frames.size).toBe(0)
    expect(num(world(), /scale\(([-\d.]+)\)/)).toBeLessThan(scaleBeforeZoom)
    expect(num(world(), /translate\(([-\d.]+)/)).toBeLessThanOrEqual(60)
  })

  it('cancels active momentum before applying trackpad pan', () => {
    const view = { width: 300, height: 240 }
    stubViewport(view.width, view.height)
    let now = 0
    vi.spyOn(performance, 'now').mockImplementation(() => now)
    let frameId = 0
    const frames = new Map<number, FrameRequestCallback>()
    vi.spyOn(globalThis, 'requestAnimationFrame').mockImplementation((cb) => {
      const id = ++frameId
      frames.set(id, cb)
      return id
    })
    vi.spyOn(globalThis, 'cancelAnimationFrame').mockImplementation((id) => {
      frames.delete(id)
    })

    const { container } = render(() => <Topology nodes={nodes} edges={edges} search="" {...base} />)
    const svg = container.querySelector('svg.topology-svg')!
    const world = () => svg.querySelector(':scope > g')!.getAttribute('transform')!
    const num = (t: string, re: RegExp) => Number(t.match(re)![1])

    fireEvent.pointerDown(svg, { pointerId: 1, pointerType: 'mouse', clientX: 100, clientY: 0 })
    now = 1
    fireEvent.pointerMove(svg, { pointerId: 1, clientX: 0, clientY: 0 })
    fireEvent.pointerUp(svg, { pointerId: 1, pointerType: 'mouse', clientX: 0, clientY: 0 })
    expect(frames.size).toBe(1)
    const beforePan = num(world(), /translate\(([-\d.]+)/)
    expect(beforePan).toBeLessThan(60)

    fireEvent.wheel(svg, { deltaMode: 0, deltaX: 100, deltaY: 0 })
    expect(frames.size).toBe(0)
    expect(num(world(), /translate\(([-\d.]+)/)).toBeLessThan(beforePan)
  })

  it('keeps active momentum self-clamped through a generic resize', () => {
    let viewWidth = 300
    const viewHeight = 240
    vi.spyOn(SVGSVGElement.prototype, 'getBoundingClientRect').mockImplementation(() => ({
      x: 0,
      y: 0,
      left: 0,
      top: 0,
      right: viewWidth,
      bottom: viewHeight,
      width: viewWidth,
      height: viewHeight,
      toJSON: () => ({}),
    }))
    let notifyResize = () => {}
    class TestResizeObserver {
      constructor(cb: ResizeObserverCallback) {
        notifyResize = () => cb([], this as unknown as ResizeObserver)
      }
      observe() {}
      unobserve() {}
      disconnect() {}
    }
    vi.stubGlobal('ResizeObserver', TestResizeObserver)
    let now = 0
    vi.spyOn(performance, 'now').mockImplementation(() => now)
    let frameId = 0
    const frames = new Map<number, FrameRequestCallback>()
    vi.spyOn(globalThis, 'requestAnimationFrame').mockImplementation((cb) => {
      const id = ++frameId
      frames.set(id, cb)
      return id
    })
    vi.spyOn(globalThis, 'cancelAnimationFrame').mockImplementation((id) => {
      frames.delete(id)
    })
    const stepFrame = () => {
      const pending = [...frames.values()]
      frames.clear()
      now += 16
      for (const cb of pending) cb(now)
    }

    const { container } = render(() => <Topology nodes={nodes} edges={edges} search="" {...base} />)
    const svg = container.querySelector('svg.topology-svg')!
    const world = () => svg.querySelector(':scope > g')!.getAttribute('transform')!
    const num = (t: string, re: RegExp) => Number(t.match(re)![1])

    fireEvent.pointerDown(svg, { pointerId: 1, pointerType: 'mouse', clientX: 100, clientY: 0 })
    now = 1
    fireEvent.pointerMove(svg, { pointerId: 1, clientX: 0, clientY: 0 })
    fireEvent.pointerUp(svg, { pointerId: 1, pointerType: 'mouse', clientX: 0, clientY: 0 })
    expect(frames.size).toBe(1)
    const draggedScale = num(world(), /scale\(([-\d.]+)\)/)

    viewWidth = 500
    notifyResize()
    expect(frames.size).toBe(2)
    stepFrame()

    const displayEdges = projectEdges(edges, base.relFilter)
    const connectedIds = new Set(displayEdges.flatMap((edge) => [edge.from, edge.to]))
    const fixtureLayout = layoutGraphWithOrphans(
      nodes.filter((node) => connectedIds.has(node.id)),
      nodes.filter((node) => !connectedIds.has(node.id)),
      displayEdges,
    )
    const expectBounded = () => {
      const resizedTx = num(world(), /translate\(([-\d.]+)/)
      const resizedTy = num(world(), /translate\([-\d.]+,([-\d.]+)/)
      const expected = clampPan(
        resizedTx,
        resizedTy,
        { width: fixtureLayout.width * draggedScale, height: fixtureLayout.height * draggedScale },
        { width: viewWidth, height: viewHeight },
      )
      expect(resizedTx).toBeCloseTo(expected.tx, 5)
      expect(resizedTy).toBeCloseTo(expected.ty, 5)
    }
    expect(frames.size).toBe(1)
    expectBounded()
    for (let i = 0; frames.size > 0 && i < 200; i++) {
      stepFrame()
      expectBounded()
    }
    expect(frames.size).toBe(0)
  })

  it('empty-state distinguishes connecting (spinner) from offline (static, points at retry)', () => {
    const connecting = render(() => <Topology nodes={[]} edges={[]} search="" {...base} connected={false} />)
    expect(connecting.container.querySelector('.topology-empty-spinner')).toBeTruthy()
    expect(connecting.container.querySelector('.topology-empty-text')?.textContent).toContain('Connecting')
    connecting.unmount()
    const offline = render(() => <Topology nodes={[]} edges={[]} search="" {...base} connected={false} offline={true} />)
    expect(offline.container.querySelector('.topology-empty-spinner')).toBeFalsy()
    expect(offline.container.querySelector('.topology-empty-text')?.textContent).toContain("Can't reach the cluster")
    expect(offline.container.querySelector('.topology-empty-reason')).toBeNull()
    offline.unmount()
    const reasoned = render(() => (
      <Topology nodes={[]} edges={[]} search="" {...base} connected={false} offline={true} offlineReason="store: discover: getting credentials: exec: executable not found" />
    ))
    const reason = reasoned.container.querySelector('.topology-empty-reason')
    expect(reason?.textContent).toContain('getting credentials')
    expect(reason?.getAttribute('title')).toContain('getting credentials')
    reasoned.unmount()
    const noAccess = render(() => (
      <Topology nodes={[]} edges={[]} search="" {...base} connected={false} offline={true} noAccess={true} />
    ))
    expect(noAccess.container.querySelector('.topology-empty-spinner')).toBeFalsy()
    expect(noAccess.container.querySelector('.topology-empty-text')?.textContent).toContain('No namespaces are visible')
    noAccess.unmount()
    const auth = render(() => (
      <Topology nodes={[]} edges={[]} search="" {...base} connected={false} offline={true} noAccess={true} authFailed={true} />
    ))
    expect(auth.container.querySelector('.topology-empty-text')?.textContent).toContain('Not signed in')
    expect(auth.container.querySelector('.topology-empty-text')?.getAttribute('role')).toBe('status')
  })

  it('tags Pod cards with kind-pod (distinct accent for the fundamental workload)', () => {
    const { container } = render(() => <Topology nodes={nodes} edges={edges} search="" {...base} />)
    expect(container.querySelectorAll('g.node.kind-pod').length).toBe(2)
  })

  it('kind chips with any non-Healthy resource get a severity dot', () => {
    const { container } = render(() => (
      <Topology nodes={nodes} edges={edges} search="" {...base} kindFilter={new Set<string>()} onKindFilter={() => {}} />
    ))
    openFilters(container)
    const chips = [...container.querySelectorAll('.kind-chip')] as HTMLButtonElement[]
    expect(chips.length).toBeGreaterThanOrEqual(2)
    const labelOf = (c: HTMLButtonElement) => c.querySelector('.kind-chip-label')?.textContent ?? ''
    const podChip = chips.find((c) => /pod/i.test(labelOf(c)))
    const depChip = chips.find((c) => /dep/i.test(labelOf(c)))
    expect(podChip?.classList.contains('troubled')).toBe(true)
    expect(podChip?.querySelector('.kind-chip-dot')).toBeTruthy()
    expect(depChip?.classList.contains('troubled')).toBe(false)
    expect(depChip?.querySelector('.kind-chip-dot')).toBeFalsy()
  })

  it('renders the health filter pills in the toolbar, one per present state', () => {
    const onHealthFilter = vi.fn()
    const { container } = render(() => (
      <Topology nodes={nodes} edges={edges} search="" {...base} onHealthFilter={onHealthFilter} />
    ))
    const pills = [...container.querySelectorAll('.topology-health-pills .legend-item')] as HTMLButtonElement[]
    expect(pills.length).toBe(2)
    expect(pills[0].textContent).toContain('Healthy')
    expect(pills[0].querySelector('.legend-count')?.textContent).toBe('2')
    expect(pills[1].textContent).toContain('Degraded')
    expect(pills[1].querySelector('.legend-count')?.textContent).toBe('1')
  })

  it('renders the full-width health-distribution stripe with one segment per present state', () => {
    const { container } = render(() => <Topology nodes={nodes} edges={edges} search="" {...base} />)
    const stripe = container.querySelector('.topology-stripe')
    expect(stripe).toBeTruthy()
    const segs = [...stripe!.querySelectorAll('span')]
    expect(segs.length).toBe(2)
    // The CSS min-width keeps a small segment visible, but jsdom cannot measure that.
    expect(segs.some((s) => s.getAttribute('title') === 'Degraded: 1')).toBe(true)
  })

  it('toggles the health filter when a pill is clicked, and clears it when the active pill is re-clicked', () => {
    const onHealthFilter = vi.fn()
    const off = render(() => <Topology nodes={nodes} edges={edges} search="" {...base} onHealthFilter={onHealthFilter} />)
    const degraded = [...off.container.querySelectorAll('.topology-health-pills .legend-item')].find((p) =>
      p.textContent?.includes('Degraded'),
    ) as HTMLButtonElement
    fireEvent.click(degraded)
    expect(onHealthFilter).toHaveBeenCalledWith('Degraded')
    cleanup()
    onHealthFilter.mockClear()
    const on = render(() => (
      <Topology nodes={nodes} edges={edges} search="" {...base} healthFilter="Degraded" onHealthFilter={onHealthFilter} />
    ))
    const active = [...on.container.querySelectorAll('.topology-health-pills .legend-item')].find((p) =>
      p.textContent?.includes('Degraded'),
    ) as HTMLButtonElement
    expect(active.classList.contains('active')).toBe(true)
    fireEvent.click(active)
    expect(onHealthFilter).toHaveBeenCalledWith(null)
  })

  it('hides the health filter pills when no onHealthFilter handler is wired (the stripe still shows)', () => {
    const { container } = render(() => <Topology nodes={nodes} edges={edges} search="" {...base} />)
    expect(container.querySelector('.topology-health-pills')).toBeNull()
    expect(container.querySelector('.topology-stripe')).toBeTruthy()
  })

  it('renders a kind-filter chip per present kind, ordered by count', () => {
    const onKindFilter = vi.fn()
    const { container } = render(() => (
      <Topology nodes={nodes} edges={edges} search="" {...base} onKindFilter={onKindFilter} kindFilter={new Set<string>()} />
    ))
    openFilters(container)
    const labels = [...container.querySelectorAll('.kind-chip-label')].map((e) => e.textContent)
    expect(labels[0]).toMatch(/POD/i)
    expect(labels.length).toBe(2)
  })

  it('folds the relationship/kind filters behind the Filters disclosure, closed by default', () => {
    const { container } = render(() => (
      <Topology nodes={nodes} edges={edges} search="" {...base} groupBy="relationship" onKindFilter={() => {}} kindFilter={new Set(['Pod'])} onRelFilter={() => {}} />
    ))
    expect(container.querySelector('.topology-kinds')).toBeNull()
    expect(container.querySelector('.topology-rels')).toBeNull()
    const btn = container.querySelector('.toolbar-filters-btn') as HTMLButtonElement
    expect(btn.getAttribute('aria-expanded')).toBe('false')
    expect(btn.querySelector('.toolbar-filters-count')?.textContent).toBe('1')
    fireEvent.click(btn)
    expect(container.querySelector('.topology-kinds')).toBeTruthy()
    expect(container.querySelector('.topology-rels')).toBeTruthy()
    expect(btn.querySelector('.toolbar-filters-count')).toBeNull()
  })

  it('fades non-matching kinds when a kind filter is active, lit ones survive', () => {
    const { container } = render(() => (
      <Topology
        nodes={nodes}
        edges={edges}
        search=""
        {...base}
        onKindFilter={() => {}}
        kindFilter={new Set(['Pod'])}
      />
    ))
    expect(faded(container)).toBe(1)
    const lit = [...container.querySelectorAll('g.node:not(.faded)')]
    expect(lit.every((g) => g.classList.contains('kind-pod'))).toBe(true)
  })

  it('hides the kind-chip row when only one kind is present (no-op filter)', () => {
    const single: KNode[] = [{ id: '1', kind: 'Pod', name: 'only-pod', health: 'Healthy' }]
    const { container } = render(() => (
      <Topology nodes={single} edges={[]} search="" {...base} onKindFilter={() => {}} kindFilter={new Set<string>()} />
    ))
    expect(container.querySelector('.topology-kinds')).toBeNull()
  })

  it('count reflects the kind filter ("2 of 3" when only Pods are active)', () => {
    const { container } = render(() => (
      <Topology
        nodes={nodes}
        edges={edges}
        search=""
        {...base}
        onKindFilter={() => {}}
        kindFilter={new Set(['Pod'])}
      />
    ))
    expect(container.querySelector('.topology-count')?.textContent).toBe('2 of 3 resources match')
  })

  it('selected node never fades, even when a filter excludes it', () => {
    const { container } = render(() => (
      <Topology
        nodes={nodes}
        edges={edges}
        search=""
        {...base}
        selectedId="2"
        onKindFilter={() => {}}
        kindFilter={new Set(['Deployment'])}
      />
    ))
    expect(faded(container)).toBe(1)
  })

  it('toggles the kind filter via the chip click handler', () => {
    const onKindFilter = vi.fn()
    const { container } = render(() => (
      <Topology nodes={nodes} edges={edges} search="" {...base} onKindFilter={onKindFilter} kindFilter={new Set<string>()} />
    ))
    openFilters(container)
    const firstChip = container.querySelector('.kind-chip') as HTMLButtonElement
    fireEvent.click(firstChip)
    expect(onKindFilter).toHaveBeenCalledWith('Pod', false)
  })

  it('shows "X of N matches" when the selected node is itself a match', () => {
    // The Degraded Pod web-abc comes before the Healthy Deployment web.
    const { container } = render(() => (
      <Topology nodes={nodes} edges={edges} search="web" {...base} selectedId="2" />
    ))
    const counter = container.querySelector('.topology-matches') as HTMLElement
    expect(counter).toBeTruthy()
    expect(counter.textContent).toBe('1 of 2')
    cleanup()
    const m = render(() => (
      <Topology nodes={nodes} edges={edges} search="web" {...base} selectedId="3" />
    ))
    const c2 = m.container.querySelector('.topology-matches') as HTMLElement
    expect(c2.textContent).toBe('2 matches')
  })

  it('the match count is a button that frames the matches on click (mouse path beside Enter)', () => {
    // jsdom cannot measure the camera move, so this checks only the button.
    const { container } = render(() => (
      <Topology nodes={nodes} edges={edges} search="web" {...base} />
    ))
    const btn = container.querySelector('.topology-matches') as HTMLButtonElement
    expect(btn.tagName).toBe('BUTTON')
    expect(btn.disabled).toBe(false)
    expect(() => btn.click()).not.toThrow()
    cleanup()

    const none = render(() => (
      <Topology nodes={nodes} edges={edges} search="zzz-nothing-matches" {...base} />
    ))
    const noneBtn = none.container.querySelector('.topology-matches') as HTMLButtonElement
    expect(noneBtn.textContent).toBe('no matches')
    expect(noneBtn.disabled).toBe(true)
  })

  it('Enter in the topology search selects the most-troubled match', () => {
    const onSelect = vi.fn()
    const { container } = render(() => (
      <Topology nodes={nodes} edges={edges} search="" {...base} onSelect={onSelect} onSearch={() => {}} />
    ))
    const input = container.querySelector('.topology-search input') as HTMLInputElement
    expect(input).toBeTruthy()
    fireEvent.keyDown(input, { key: 'Enter' })
    expect(onSelect).not.toHaveBeenCalled()
    cleanup()
    const onSelect2 = vi.fn()
    const m = render(() => (
      <Topology nodes={nodes} edges={edges} search="web" {...base} onSelect={onSelect2} onSearch={() => {}} />
    ))
    fireEvent.keyDown(m.container.querySelector('.topology-search input') as HTMLInputElement, { key: 'Enter' })
    // The Degraded Pod web-abc comes before the Healthy Deployment web.
    expect(onSelect2).toHaveBeenCalledWith('2')
  })

  it('clicking the already-selected card calls onDeselect after the click delay', () => {
    vi.useFakeTimers()
    try {
      const onSelect = vi.fn()
      const onDeselect = vi.fn()
      const { container } = render(() => (
        <Topology nodes={nodes} edges={edges} search="" {...base} selectedId="2" onSelect={onSelect} onDeselect={onDeselect} />
      ))
      // For about 220 ms, a double-click can still cancel the deselect.
      const card = container.querySelector('g.node.selected') as SVGGElement
      expect(card).toBeTruthy()
      fireEvent.click(card)
      expect(onDeselect).not.toHaveBeenCalled()
      vi.advanceTimersByTime(250)
      flush()
      expect(onDeselect).toHaveBeenCalled()
      expect(onSelect).not.toHaveBeenCalled()
    } finally {
      vi.useRealTimers()
    }
  })

  it('double-clicking a card cancels the deferred deselect and keeps it selected', () => {
    vi.useFakeTimers()
    try {
      const onSelect = vi.fn()
      const onDeselect = vi.fn()
      const { container } = render(() => (
        <Topology nodes={nodes} edges={edges} search="" {...base} selectedId="2" onSelect={onSelect} onDeselect={onDeselect} />
      ))
      const card = container.querySelector('g.node.selected') as SVGGElement
      fireEvent.click(card)
      fireEvent.dblClick(card)
      vi.advanceTimersByTime(250)
      flush()
      expect(onDeselect).not.toHaveBeenCalled()
      expect(onSelect).toHaveBeenCalledWith('2')
    } finally {
      vi.useRealTimers()
    }
  })

  it('clicking a kind-grouping kind group bg solos that kind', () => {
    const onKindFilter = vi.fn()
    const { container } = render(() => (
      <Topology
        nodes={nodes}
        edges={edges}
        search=""
        {...base}
        onKindFilter={onKindFilter}
        kindFilter={new Set<string>()}
        groupBy="kind"
      />
    ))
    // The layout decides which group comes first.
    const groupBg = container.querySelector('.kind-group .kind-group-bg') as SVGRectElement
    expect(groupBg).toBeTruthy()
    fireEvent.click(groupBg)
    expect(onKindFilter).toHaveBeenCalledOnce()
    const [kind, solo] = onKindFilter.mock.calls[0]
    expect(['Pod', 'Deployment']).toContain(kind)
    expect(solo).toBe(true)
  })

  it('Shift+click on a kind chip dispatches solo=true', () => {
    const onKindFilter = vi.fn()
    const { container } = render(() => (
      <Topology nodes={nodes} edges={edges} search="" {...base} onKindFilter={onKindFilter} kindFilter={new Set<string>()} />
    ))
    openFilters(container)
    const firstChip = container.querySelector('.kind-chip') as HTMLButtonElement
    fireEvent.click(firstChip, { shiftKey: true })
    expect(onKindFilter).toHaveBeenCalledWith('Pod', true)
  })

  it('the kind toolbar is a single Tab stop with arrow-key roving (APG toolbar pattern)', () => {
    const { container } = render(() => (
      <Topology nodes={nodes} edges={edges} search="" {...base} onKindFilter={vi.fn()} kindFilter={new Set<string>()} />
    ))
    openFilters(container)
    const toolbar = container.querySelector('.topology-kinds') as HTMLElement
    const chips = [...toolbar.querySelectorAll('button')] as HTMLButtonElement[]
    expect(chips.length).toBeGreaterThan(1)
    expect(chips.filter((c) => c.tabIndex === 0).length).toBe(1)
    expect(chips[0].tabIndex).toBe(0)
    chips[0].focus()
    toolbar.dispatchEvent(new KeyboardEvent('keydown', { key: 'ArrowRight', bubbles: true }))
    flush()
    expect(document.activeElement).toBe(chips[1])
    toolbar.dispatchEvent(new KeyboardEvent('keydown', { key: 'Home', bubbles: true }))
    flush()
    expect(document.activeElement).toBe(chips[0])
  })

  it('Nodes view renders a capacity row per node with a usage segment per pod', () => {
    const nodesV: KNode[] = [
      { id: 'node-a', kind: 'Node', name: 'host-1', health: 'Healthy', allocatable: { cpuMilli: 4000, memBytes: 8 * 1024 ** 3 } },
      { id: 'p1', kind: 'Pod', name: 'p1', health: 'Healthy', host: 'host-1', requests: { cpuMilli: 200 } },
      { id: 'p2', kind: 'Pod', name: 'p2', health: 'Healthy', host: 'host-1', requests: { cpuMilli: 100 } },
    ]
    const capacity = { nodes: nodesV, usage: { items: { p1: { cpuMilli: 150 }, p2: { cpuMilli: 80 } } } }
    const { container } = render(() => (
      <Topology nodes={nodesV} edges={[]} search="" {...base} groupBy="nodes" capacity={capacity} namespace="" />
    ))
    expect(container.querySelectorAll('.cap-row').length).toBe(1)
    expect(container.querySelectorAll('.cap-seg.use').length).toBe(2)
    const axis = [...container.querySelectorAll('.cap-axis-label')]
    expect(axis.some((e) => e.textContent?.startsWith('Req'))).toBe(true)
    expect(axis.some((e) => e.textContent?.startsWith('Use'))).toBe(true)
    expect(axis.every((e) => e.querySelector('title'))).toBe(true)
    expect(container.querySelectorAll('g.edges > g').length).toBe(0)
  })

  it('Nodes view shows pod count against the node pod capacity, ambering a node near its ceiling', () => {
    const roomy: KNode[] = [
      { id: 'node-a', kind: 'Node', name: 'host-1', health: 'Healthy', allocatable: { cpuMilli: 4000, pods: 110 } },
      { id: 'p1', kind: 'Pod', name: 'p1', health: 'Healthy', host: 'host-1' },
      { id: 'p2', kind: 'Pod', name: 'p2', health: 'Healthy', host: 'host-1' },
    ]
    const roomyCap = { nodes: roomy, usage: { items: {} } }
    const { container: c1 } = render(() => (
      <Topology nodes={roomy} edges={[]} search="" {...base} groupBy="nodes" capacity={roomyCap} namespace="" />
    ))
    const meta1 = c1.querySelector('.cap-row-meta') as SVGElement
    expect(meta1.textContent).toContain('2 / 110 pods')
    expect(meta1.classList.contains('near-cap')).toBe(false)

    const full: KNode[] = [
      { id: 'node-b', kind: 'Node', name: 'host-2', health: 'Healthy', allocatable: { cpuMilli: 4000, pods: 2 } },
      { id: 'q1', kind: 'Pod', name: 'q1', health: 'Healthy', host: 'host-2' },
      { id: 'q2', kind: 'Pod', name: 'q2', health: 'Healthy', host: 'host-2' },
    ]
    const fullCap = { nodes: full, usage: { items: {} } }
    const { container: c2 } = render(() => (
      <Topology nodes={full} edges={[]} search="" {...base} groupBy="nodes" capacity={fullCap} namespace="" />
    ))
    const meta2 = c2.querySelector('.cap-row-meta') as SVGElement
    expect(meta2.textContent).toContain('2 / 2 pods')
    expect(meta2.classList.contains('near-cap')).toBe(true)

    // Some virtual-kubelet nodes report a cap of 0.
    const zeroCap: KNode[] = [
      { id: 'node-c', kind: 'Node', name: 'host-3', health: 'Healthy', allocatable: { cpuMilli: 4000, pods: 0 } },
      { id: 'z1', kind: 'Pod', name: 'z1', health: 'Healthy', host: 'host-3' },
    ]
    const { container: c3 } = render(() => (
      <Topology nodes={zeroCap} edges={[]} search="" {...base} groupBy="nodes" capacity={{ nodes: zeroCap, usage: { items: {} } }} namespace="" />
    ))
    const meta3 = c3.querySelector('.cap-row-meta') as SVGElement
    expect(meta3.textContent).toContain('1 pod')
    expect(meta3.textContent).not.toContain('/ 0')
    expect(meta3.classList.contains('near-cap')).toBe(false)

    // An EKS Fargate node always runs exactly one Pod.
    const fargate: KNode[] = [
      { id: 'node-f', kind: 'Node', name: 'fargate-ip-10-0-0-1', health: 'Healthy', allocatable: { cpuMilli: 2000, pods: 1 } },
      { id: 'f1', kind: 'Pod', name: 'f1', health: 'Healthy', host: 'fargate-ip-10-0-0-1' },
    ]
    const { container: c4 } = render(() => (
      <Topology nodes={fargate} edges={[]} search="" {...base} groupBy="nodes" capacity={{ nodes: fargate, usage: { items: {} } }} namespace="" />
    ))
    const meta4 = c4.querySelector('.cap-row-meta') as SVGElement
    expect(meta4.textContent).toContain('1 pod')
    expect(meta4.textContent).not.toContain('/ 1')
    expect(meta4.classList.contains('near-cap')).toBe(false)
  })

  it('Nodes view shows node pod-fill alongside the namespace subset in namespace scope', () => {
    const nodesV: KNode[] = [
      { id: 'node-a', kind: 'Node', name: 'host-1', health: 'Healthy', allocatable: { cpuMilli: 4000, pods: 110 } },
      { id: 'p1', kind: 'Pod', name: 'p1', namespace: 'app', health: 'Healthy', host: 'host-1' },
      { id: 'p2', kind: 'Pod', name: 'p2', namespace: 'other', health: 'Healthy', host: 'host-1' },
    ]
    const capacity = { nodes: nodesV, usage: { items: {} } }
    const { container } = render(() => (
      <Topology nodes={nodesV} edges={[]} search="" {...base} groupBy="nodes" capacity={capacity} namespace="app" />
    ))
    const meta = container.querySelector('.cap-row-meta') as SVGElement
    expect(meta.textContent).toContain('1 pod (+1 in other namespaces · 2/110 on node)')
  })

  it('Nodes view marks a cordoned node row in words', () => {
    const nodesV: KNode[] = [
      { id: 'node-a', kind: 'Node', name: 'host-1', health: 'Suspended', status: 'Ready,SchedulingDisabled', allocatable: { cpuMilli: 4000 } },
      { id: 'node-b', kind: 'Node', name: 'host-2', health: 'Healthy', status: 'Ready', allocatable: { cpuMilli: 4000 } },
    ]
    const capacity = { nodes: nodesV, usage: { items: {} } }
    const { container } = render(() => (
      <Topology nodes={nodesV} edges={[]} search="" {...base} groupBy="nodes" capacity={capacity} namespace="" />
    ))
    const marks = [...container.querySelectorAll('.cap-cordoned')]
    expect(marks).toHaveLength(1)
    expect(marks[0].textContent).toContain('cordoned')
    expect(marks[0].querySelector('title')?.textContent).toContain('Scheduling disabled')
  })

  it('Nodes view hover-spotlight recedes the WHOLE other node row, not just its segments', () => {
    const nodesV: KNode[] = [
      { id: 'node-a', kind: 'Node', name: 'host-1', health: 'Healthy', allocatable: { cpuMilli: 4000 } },
      { id: 'node-b', kind: 'Node', name: 'host-2', health: 'Healthy', allocatable: { cpuMilli: 4000 } },
      { id: 'p1', kind: 'Pod', name: 'p1', namespace: 'app', health: 'Healthy', host: 'host-1', requests: { cpuMilli: 500 } },
      { id: 'p2', kind: 'Pod', name: 'p2', namespace: 'app', health: 'Healthy', host: 'host-2', requests: { cpuMilli: 500 } },
    ]
    const capacity = { nodes: nodesV, usage: { items: { p1: { cpuMilli: 400 }, p2: { cpuMilli: 400 } } } }
    const { container } = render(() => (
      <Topology nodes={nodesV} edges={[]} search="" {...base} groupBy="nodes" capacity={capacity} namespace="app" />
    ))
    const rowOf = (host: string) =>
      [...container.querySelectorAll<SVGGElement>('.cap-row')].find((g) => g.textContent?.includes(host))!
    expect(rowOf('host-1').classList.contains('faded')).toBe(false)
    expect(rowOf('host-2').classList.contains('faded')).toBe(false)
    const p1Seg = container.querySelector('.cap-seg.use:not(.other):not(.small)') as SVGElement
    fireEvent.pointerMove(p1Seg)
    expect(rowOf('host-1').classList.contains('faded')).toBe(false)
    expect(rowOf('host-2').classList.contains('faded')).toBe(true)
  })

  it('Nodes view dims other-namespace pods as a distinct gray group', () => {
    const nodesV: KNode[] = [
      { id: 'node-a', kind: 'Node', name: 'host-1', health: 'Healthy', allocatable: { cpuMilli: 4000 } },
      { id: 'p1', kind: 'Pod', name: 'p1', namespace: 'app', health: 'Healthy', host: 'host-1' },
      { id: 'p2', kind: 'Pod', name: 'p2', namespace: 'kube-system', health: 'Healthy', host: 'host-1' },
    ]
    const capacity = { nodes: nodesV, usage: { items: { p1: { cpuMilli: 50 }, p2: { cpuMilli: 90 } } } }
    const { container } = render(() => (
      <Topology nodes={nodesV} edges={[]} search="" {...base} groupBy="nodes" capacity={capacity} namespace="app" />
    ))
    expect(container.querySelectorAll('.cap-seg.use:not(.other)').length).toBe(1)
    expect(container.querySelectorAll('.cap-seg.use.other').length).toBe(1)
  })

  it('Nodes view count headlines displayed pods, not the namespace inventory', () => {
    // The graph holds the whole namespace, but this view draws only Nodes and Pods.
    const inventory: KNode[] = [
      { id: 'node-a', kind: 'Node', name: 'host-1', health: 'Healthy', allocatable: { cpuMilli: 4000 } },
      { id: 'p1', kind: 'Pod', name: 'p1', namespace: 'app', health: 'Healthy', host: 'host-1' },
      { id: 'p2', kind: 'Pod', name: 'p2', namespace: 'app', health: 'Degraded', host: 'host-1' },
      { id: 'cm1', kind: 'ConfigMap', name: 'cm1', namespace: 'app', health: 'Healthy' },
      { id: 'cm2', kind: 'ConfigMap', name: 'cm2', namespace: 'app', health: 'Healthy' },
      { id: 's1', kind: 'Secret', name: 's1', namespace: 'app', health: 'Healthy' },
    ]
    const capacity = { nodes: inventory.filter((n) => n.kind === 'Node' || n.kind === 'Pod'), usage: { items: {} } }
    const { container } = render(() => (
      <Topology nodes={inventory} edges={[]} search="" {...base} groupBy="nodes" capacity={capacity} namespace="app" />
    ))
    expect(container.querySelector('.topology-count')?.textContent).toBe('2 pods · 1 node')
    cleanup()
    const filtered = render(() => (
      <Topology nodes={inventory} edges={[]} search="" {...base} groupBy="nodes" capacity={capacity} namespace="app" healthFilter="Degraded" />
    ))
    expect(filtered.container.querySelector('.topology-count')?.textContent).toBe('1 of 2 pods match')
  })

  it('Relationships facet appears only in the relationship grouping (Nodes + Kind draw no edges)', () => {
    const nodesV: KNode[] = [
      { id: 'node-a', kind: 'Node', name: 'host-1', health: 'Healthy', allocatable: { cpuMilli: 4000 } },
      { id: 'p1', kind: 'Pod', name: 'p1', health: 'Healthy', host: 'host-1' },
    ]
    const capacity = { nodes: nodesV, usage: { items: { p1: { cpuMilli: 50 } } } }
    // Every render below gets this edge, so a missing facet comes from the view.
    const relEdges: KEdge[] = [{ from: 'node-a', to: 'p1', type: 'ownerReference' }]
    const inNodes = render(() => (
      <Topology nodes={nodesV} edges={relEdges} search="" {...base} groupBy="nodes" capacity={capacity} namespace="" onRelFilter={() => {}} />
    ))
    openFilters(inNodes.container)
    expect(inNodes.container.querySelector('.topology-rels')).toBeNull()
    cleanup()
    const inKind = render(() => (
      <Topology nodes={nodesV} edges={relEdges} search="" {...base} groupBy="kind" onRelFilter={() => {}} />
    ))
    openFilters(inKind.container)
    expect(inKind.container.querySelector('.topology-rels')).toBeNull()
    cleanup()
    const inRel = render(() => (
      <Topology nodes={nodesV} edges={relEdges} search="" {...base} groupBy="relationship" onRelFilter={() => {}} />
    ))
    openFilters(inRel.container)
    expect(inRel.container.querySelector('.topology-rels')).not.toBeNull()
  })

  it('folds the secondary relationship lenses behind a "+N more" disclosure, expandable in place', () => {
    localStorage.removeItem('kd:relsExpanded')
    const ns: KNode[] = [
      { id: 'd', kind: 'Deployment', name: 'web', health: 'Healthy' },
      { id: 'p', kind: 'Pod', name: 'web-1', health: 'Healthy' },
      { id: 'svc', kind: 'Service', name: 'web', health: 'Healthy' },
      { id: 'sm', kind: 'ServiceMonitor', name: 'web', health: 'Healthy' },
    ]
    const es: KEdge[] = [
      { from: 'd', to: 'p', type: 'ownerReference' },
      { from: 'sm', to: 'svc', type: 'scrapes' },
    ]
    const { container } = render(() => (
      <Topology nodes={ns} edges={es} search="" {...base} groupBy="relationship" onRelFilter={() => {}} />
    ))
    openFilters(container)
    const labels = () => [...container.querySelectorAll('.topology-rels .rel-chip')].map((c) => c.textContent?.replace(/\d+$/, '').trim())
    expect(labels()).toContain('Ownership')
    expect(labels().some((l) => l?.startsWith('Monitoring'))).toBe(false)
    const more = container.querySelector('.rel-more') as HTMLButtonElement
    expect(more.textContent).toBe('+1 more')
    expect(more.getAttribute('aria-expanded')).toBe('false')
    fireEvent.click(more)
    expect(labels().some((l) => l?.startsWith('Monitoring'))).toBe(true)
    expect((container.querySelector('.rel-more') as HTMLButtonElement).textContent).toBe('less')
    localStorage.removeItem('kd:relsExpanded')
  })

  it('Nodes view tallies Health over the displayed set only (cluster Nodes + own-namespace Pods)', () => {
    // The Nodes view draws neither the Deployment nor the Service.
    const graph: KNode[] = [
      { id: 'd1', kind: 'Deployment', name: 'web', health: 'Degraded' },
      { id: 's1', kind: 'Service', name: 'svc', health: 'Progressing' },
      { id: 'p1', kind: 'Pod', name: 'p1', namespace: 'app', health: 'Degraded' },
    ]
    const capacity = {
      nodes: [
        { id: 'node-a', kind: 'Node', name: 'host-1', health: 'Healthy', allocatable: { cpuMilli: 4000 } },
        { id: 'p1', kind: 'Pod', name: 'p1', namespace: 'app', health: 'Degraded', host: 'host-1' },
        { id: 'p2', kind: 'Pod', name: 'p2', namespace: 'kube-system', health: 'Unknown', host: 'host-1' },
      ] as KNode[],
      usage: { items: { p1: { cpuMilli: 50 }, p2: { cpuMilli: 90 } } },
    }
    const { container } = render(() => (
      <Topology nodes={graph} edges={[]} search="" {...base} groupBy="nodes" capacity={capacity} namespace="app" onHealthFilter={() => {}} />
    ))
    const pills = [...container.querySelectorAll('.topology-health-pills .legend-item')] as HTMLButtonElement[]
    const counts = Object.fromEntries(
      pills.map((p) => [p.textContent?.replace(/\d+$/, '').trim(), p.querySelector('.legend-count')?.textContent]),
    )
    expect(counts).toEqual({ Healthy: '1', Degraded: '1' })
    expect(container.querySelector('.topology-stripe')!.querySelectorAll('span').length).toBe(2)
  })

  it('Nodes view folds many tiny pods into one explicit "small pods" block, not a wall of floors', () => {
    const nodesV: KNode[] = [{ id: 'node-a', kind: 'Node', name: 'host-1', health: 'Healthy', allocatable: { cpuMilli: 8000 } }]
    const items: Record<string, { cpuMilli: number }> = { big: { cpuMilli: 600 } }
    for (let i = 0; i < 12; i++) {
      nodesV.push({ id: `t${i}`, kind: 'Pod', name: `t${i}`, health: 'Healthy', host: 'host-1' })
      items[`t${i}`] = { cpuMilli: 1 }
    }
    nodesV.push({ id: 'big', kind: 'Pod', name: 'big', health: 'Healthy', host: 'host-1' })
    const capacity = { nodes: nodesV, usage: { items } }
    const { container } = render(() => (
      <Topology nodes={nodesV} edges={[]} search="" {...base} groupBy="nodes" capacity={capacity} namespace="" />
    ))
    expect(container.querySelectorAll('.cap-seg.use:not(.other):not(.small)').length).toBe(1)
    expect(container.querySelectorAll('.cap-seg.use.small').length).toBe(1)
  })

  it('Nodes view: expanded bars fill with usage and extend past the request/limit tick when over', () => {
    const nodesV: KNode[] = [
      { id: 'node-a', kind: 'Node', name: 'host-1', health: 'Healthy', allocatable: { cpuMilli: 4000 } },
      { id: 'p1', kind: 'Pod', name: 'p1', health: 'Healthy', host: 'host-1', requests: { cpuMilli: 100 }, limits: { cpuMilli: 200 } },
    ]
    // 150m is under the 200m limit, but over the 100m request.
    const capacity = { nodes: nodesV, usage: { items: { p1: { cpuMilli: 150 } } } }
    const { container } = render(() => (
      <Topology nodes={nodesV} edges={[]} search="" {...base} groupBy="nodes" capacity={capacity} namespace="" />
    ))
    fireEvent.click(container.querySelector('.cap-node-frame') as Element)
    expect(container.querySelectorAll('.cap-bullet').length).toBe(1)
    expect(container.querySelectorAll('.cap-bullet .cap-bullet-tick').length).toBe(2)
    expect(container.querySelectorAll('.cap-bullet .cap-burst-overlay.req').length).toBe(1)
    expect(container.querySelectorAll('.cap-bullet .cap-burst-overlay.use').length).toBe(0)
  })

  it('leaving the Nodes view does not fade cluster Nodes out as cards', () => {
    const [groupBy, setGroupBy] = createSignal<'nodes' | 'relationship'>('nodes')
    const capacity = { nodes: [{ id: 'n1', kind: 'Node', name: 'worker-1', health: 'Healthy' } as KNode] }
    const { container } = render(() => (
      <Topology nodes={nodes} edges={edges} search="" {...base} groupBy={groupBy()} namespace="shop" capacity={capacity} />
    ))
    setGroupBy('relationship')
    flush()
    expect(container.querySelectorAll('g.node.exiting')).toHaveLength(0)
    expect(container.querySelectorAll('g.node')).toHaveLength(3)
  })

  it('Nodes view: an expandable node row is a keyboard-operable button (role/aria-expanded + Enter)', () => {
    const nodesV: KNode[] = [
      { id: 'node-a', kind: 'Node', name: 'host-1', health: 'Healthy', allocatable: { cpuMilli: 4000 } },
      { id: 'p1', kind: 'Pod', name: 'p1', health: 'Healthy', host: 'host-1', requests: { cpuMilli: 100 } },
    ]
    const capacity = { nodes: nodesV, usage: { items: { p1: { cpuMilli: 80 } } } }
    const { container } = render(() => (
      <Topology nodes={nodesV} edges={[]} search="" {...base} groupBy="nodes" capacity={capacity} namespace="" />
    ))
    const row = container.querySelector('.cap-row') as SVGGElement
    expect(row.getAttribute('role')).toBe('button')
    expect(row.getAttribute('tabindex')).toBe('0')
    expect(row.getAttribute('aria-label')).toMatch(/host-1, 1 pod — expand node/)
    expect(row.getAttribute('aria-expanded')).toBe('false')
    expect(container.querySelectorAll('.cap-bullet').length).toBe(0)
    row.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', bubbles: true }))
    flush()
    expect((container.querySelector('.cap-row') as SVGGElement).getAttribute('aria-expanded')).toBe('true')
    expect(container.querySelectorAll('.cap-bullet').length).toBe(1)
  })

  it('Nodes view: clicking an expanded pod card selects that pod', () => {
    const nodesV: KNode[] = [
      { id: 'node-a', kind: 'Node', name: 'host-1', health: 'Healthy', allocatable: { cpuMilli: 4000 } },
      { id: 'p1', kind: 'Pod', name: 'p1', health: 'Healthy', host: 'host-1', requests: { cpuMilli: 100 } },
    ]
    const capacity = { nodes: nodesV, usage: { items: { p1: { cpuMilli: 80 } } } }
    let selected: string | null = null
    const { container } = render(() => (
      <Topology nodes={nodesV} edges={[]} search="" {...base} groupBy="nodes" capacity={capacity} namespace="" onSelect={(id) => (selected = id)} />
    ))
    fireEvent.click(container.querySelector('.cap-node-frame') as Element)
    fireEvent.click(container.querySelector('.cap-bullet') as Element)
    expect(selected).toBe('p1')
  })

  it('Nodes view: keyboard-selecting a pod in an expanded row frames that pod card', () => {
    const view = { width: 800, height: 500, topInset: 64 }
    stubViewport(view.width, view.height)
    stubToolbarHeight(view.topInset)
    const animation = stubAnimationFrames()
    const nodesV: KNode[] = [
      { id: 'node-a', kind: 'Node', name: 'host-1', health: 'Healthy', allocatable: { cpuMilli: 4000 } },
      ...Array.from({ length: 8 }, (_, i): KNode => ({
        id: `pod-${i}`,
        kind: 'Pod',
        name: `pod-${i}`,
        health: 'Healthy',
        host: 'host-1',
        requests: { cpuMilli: 100 + i * 10 },
      })),
    ]
    const usage = {
      items: Object.fromEntries(Array.from({ length: 8 }, (_, i) => [`pod-${i}`, { cpuMilli: 80 + i * 10 }])),
    }
    const capacity = { nodes: nodesV, usage }
    const [selectedId, setSelectedId] = createSignal<string | null>(null)
    const { container } = render(() => (
      <Topology
        nodes={nodesV}
        edges={[]}
        search=""
        {...base}
        groupBy="nodes"
        capacity={capacity}
        namespace=""
        selectedId={selectedId()}
        onSelect={setSelectedId}
      />
    ))
    const svg = container.querySelector('svg.topology-svg')!
    const world = () => svg.querySelector(':scope > g')!.getAttribute('transform')!
    const num = (t: string, re: RegExp) => Number(t.match(re)![1])

    fireEvent.click(container.querySelector('.cap-node-frame') as Element)
    expect(container.querySelectorAll('.cap-bullet').length).toBe(8)
    const expandedLayout = layoutGraphByCapacity(
      nodesV,
      usage.items,
      'cpu',
      '',
      new Set(['host:host-1']),
    )
    const expectedPodFrame = (id: string) => {
      const bullet = expandedLayout.rows[0].bullets.find((item) => item.node.id === id)!
      const box = bullet.box!
      const focusBox = { x: box.x, y: box.y, width: bullet.focusW ?? box.width, height: box.height }
      const center = {
        x: focusBox.x + focusBox.width / 2,
        y: focusBox.y + focusBox.height / 2,
        width: focusBox.width,
        height: focusBox.height,
      }
      const bounds = boundingBox([center])
      const target = fitBox(bounds, view, selectionMaxScale(bounds.width, bounds.height))
      return {
        target,
        pan: clampPan(
          target.tx,
          target.ty,
          { width: expandedLayout.width * target.scale, height: expandedLayout.height * target.scale },
          view,
        ),
      }
    }
    const expectFrame = ({ target, pan }: ReturnType<typeof expectedPodFrame>) => {
      const actual = world()
      expect(num(actual, /scale\(([-\d.]+)\)/)).toBeCloseTo(target.scale, 5)
      expect(num(actual, /translate\(([-\d.]+)/)).toBeCloseTo(pan.tx, 5)
      expect(num(actual, /translate\([-\d.]+,([-\d.]+)/)).toBeCloseTo(pan.ty, 5)
    }

    animation.frames.clear()
    setSelectedId('pod-7')
    flush()
    animation.step()
    animation.drain()
    const pod7Frame = expectedPodFrame('pod-7')
    expectFrame(pod7Frame)

    fireEvent.wheel(svg, { deltaMode: 0, deltaX: 99_999, deltaY: 99_999 })
    animation.frames.clear()
    fireEvent.dblClick(svg)
    animation.drain()

    expectFrame(pod7Frame)

    const selectedBullet = [...container.querySelectorAll('.cap-bullet')]
      .find((element) => element.textContent?.includes('pod-7'))!
    fireEvent.click(selectedBullet)
    setSelectedId('pod-0')
    flush()
    animation.step()
    animation.drain()
    expectFrame(expectedPodFrame('pod-0'))
  })

  it('Nodes view: clicking the node name selects the Node (opens its drawer), not expand', () => {
    const nodesV: KNode[] = [
      { id: 'node-a', kind: 'Node', name: 'host-1', health: 'Healthy', allocatable: { cpuMilli: 4000 } },
      { id: 'p1', kind: 'Pod', name: 'p1', health: 'Healthy', host: 'host-1', requests: { cpuMilli: 100 } },
    ]
    const capacity = { nodes: nodesV, usage: { items: { p1: { cpuMilli: 80 } } } }
    let selected: string | null = null
    const { container } = render(() => (
      <Topology nodes={nodesV} edges={[]} search="" {...base} groupBy="nodes" capacity={capacity} namespace="" onSelect={(id) => (selected = id)} />
    ))
    const name = container.querySelector('.cap-row-host') as Element
    fireEvent.click(name)
    expect(selected).toBe('node-a')
    expect(container.querySelector('.cap-node-frame.expanded')).toBeNull()
  })

  it('Nodes view: the selected Node accents both its name and its card frame', () => {
    const nodesV: KNode[] = [
      { id: 'node-a', kind: 'Node', name: 'host-1', health: 'Healthy', allocatable: { cpuMilli: 4000 } },
      { id: 'p1', kind: 'Pod', name: 'p1', health: 'Healthy', host: 'host-1', requests: { cpuMilli: 100 } },
    ]
    const capacity = { nodes: nodesV, usage: { items: { p1: { cpuMilli: 80 } } } }
    const { container } = render(() => (
      <Topology nodes={nodesV} edges={[]} search="" {...base} groupBy="nodes" capacity={capacity} namespace="" selectedId="node-a" />
    ))
    expect(container.querySelector('.cap-row-host.selected')).not.toBeNull()
    expect(container.querySelector('.cap-node-frame.selected')).not.toBeNull()
  })

  it('Nodes view: the node-usage backdrop shows an overhead tooltip (node total − pod sum)', () => {
    const nodesV: KNode[] = [
      { id: 'node-a', kind: 'Node', name: 'host-1', health: 'Healthy', allocatable: { cpuMilli: 4000 } },
      { id: 'p1', kind: 'Pod', name: 'p1', health: 'Healthy', host: 'host-1', requests: { cpuMilli: 100 } },
    ]
    // 300m on the node and 100m in its Pod leave 200m of overhead.
    const capacity = { nodes: nodesV, usage: { items: { 'node-a': { cpuMilli: 300 }, p1: { cpuMilli: 100 } } } }
    const { container } = render(() => (
      <Topology nodes={nodesV} edges={[]} search="" {...base} groupBy="nodes" capacity={capacity} namespace="" />
    ))
    fireEvent.pointerMove(container.querySelector('.cap-track-nodeuse') as Element, { clientX: 50, clientY: 50 })
    const tip = container.querySelector('.cap-tooltip')!
    expect(tip.textContent).toContain('Overhead')
    expect(tip.querySelector('.cap-tooltip-value')?.textContent).toBe('200m')
  })

  it('Nodes view: hovering a pod segment shows only that part\'s amount (use vs req)', () => {
    const nodesV: KNode[] = [
      { id: 'node-a', kind: 'Node', name: 'host-1', health: 'Healthy', allocatable: { cpuMilli: 4000 } },
      { id: 'p1', kind: 'Pod', name: 'p1', health: 'Healthy', host: 'host-1', requests: { cpuMilli: 300 } },
    ]
    const capacity = { nodes: nodesV, usage: { items: { p1: { cpuMilli: 120 } } } }
    const { container } = render(() => (
      <Topology nodes={nodesV} edges={[]} search="" {...base} groupBy="nodes" capacity={capacity} namespace="" />
    ))
    fireEvent.pointerMove(container.querySelector('.cap-seg.use') as Element, { clientX: 50, clientY: 50 })
    expect(container.querySelector('.cap-tooltip-value')?.textContent).toBe('120m')
    fireEvent.pointerMove(container.querySelector('.cap-seg.req') as Element, { clientX: 50, clientY: 50 })
    expect(container.querySelector('.cap-tooltip-value')?.textContent).toBe('300m')
  })

  it('Nodes view: hovering the overhead backdrop fades every pod segment (spotlight)', () => {
    const nodesV: KNode[] = [
      { id: 'node-a', kind: 'Node', name: 'host-1', health: 'Healthy', allocatable: { cpuMilli: 4000 } },
      { id: 'p1', kind: 'Pod', name: 'p1', health: 'Healthy', host: 'host-1', requests: { cpuMilli: 100 } },
      { id: 'p2', kind: 'Pod', name: 'p2', health: 'Healthy', host: 'host-1', requests: { cpuMilli: 100 } },
    ]
    const capacity = { nodes: nodesV, usage: { items: { 'node-a': { cpuMilli: 300 }, p1: { cpuMilli: 80 }, p2: { cpuMilli: 80 } } } }
    const { container } = render(() => (
      <Topology nodes={nodesV} edges={[]} search="" {...base} groupBy="nodes" capacity={capacity} namespace="" />
    ))
    expect(container.querySelectorAll('.cap-seg.use.faded').length).toBe(0)
    fireEvent.pointerMove(container.querySelector('.cap-track-nodeuse') as Element, { clientX: 50, clientY: 50 })
    expect(container.querySelectorAll('.cap-seg.use:not(.small):not(.other)').length).toBeGreaterThan(0)
    expect(container.querySelectorAll('.cap-seg.use:not(.small):not(.other):not(.faded)').length).toBe(0)
  })

  it('Nodes view: a near-limit pod gets a fixed-size warning notch; a comfortable pod none', () => {
    const nodesV: KNode[] = [
      { id: 'node-a', kind: 'Node', name: 'host-1', health: 'Healthy', allocatable: { cpuMilli: 4000 } },
      { id: 'hot', kind: 'Pod', name: 'hot', health: 'Healthy', host: 'host-1', requests: { cpuMilli: 100 }, limits: { cpuMilli: 100 } },
      { id: 'cool', kind: 'Pod', name: 'cool', health: 'Healthy', host: 'host-1', requests: { cpuMilli: 100 }, limits: { cpuMilli: 1000 } },
    ]
    const capacity = { nodes: nodesV, usage: { items: { hot: { cpuMilli: 95 }, cool: { cpuMilli: 95 } } } }
    const { container } = render(() => (
      <Topology nodes={nodesV} edges={[]} search="" {...base} groupBy="nodes" capacity={capacity} namespace="" />
    ))
    expect(container.querySelectorAll('.cap-near-marker').length).toBe(1)
    fireEvent.pointerMove(container.querySelector('.cap-seg.use.near') as Element, { clientX: 50, clientY: 50 })
    expect(container.querySelector('.cap-tooltip-sub')?.textContent).toBe('near its CPU limit — throttling')
  })

  it('Nodes view: an aggregate fold\'s tooltip says what a click does (toggle the row)', () => {
    const nodesV: KNode[] = [
      { id: 'node-a', kind: 'Node', name: 'host-1', health: 'Healthy', allocatable: { cpuMilli: 4000 } },
      { id: 'p1', kind: 'Pod', name: 'p1', health: 'Healthy', host: 'host-1', namespace: 'team-a', requests: { cpuMilli: 100 } },
      { id: 'p2', kind: 'Pod', name: 'p2', health: 'Healthy', host: 'host-1', namespace: 'team-b', requests: { cpuMilli: 100 } },
    ]
    const capacity = { nodes: nodesV, usage: { items: { p1: { cpuMilli: 80 }, p2: { cpuMilli: 80 } } } }
    const { container } = render(() => (
      <Topology nodes={nodesV} edges={[]} search="" {...base} groupBy="nodes" capacity={capacity} namespace="team-a" />
    ))
    fireEvent.pointerMove(container.querySelector('.cap-seg.use.other') as Element, { clientX: 50, clientY: 50 })
    expect(container.querySelector('.cap-tooltip-name')?.textContent).toBe('Other namespaces')
    expect(container.querySelector('.cap-tooltip-hint')?.textContent).toContain('expand')
    // The new layout replaces the element, so query it again.
    fireEvent.click(container.querySelector('.cap-row') as Element)
    expect(container.querySelector('.cap-row')?.getAttribute('aria-expanded')).toBe('true')
    fireEvent.pointerMove(container.querySelector('.cap-seg.use.other') as Element, { clientX: 50, clientY: 50 })
    expect(container.querySelector('.cap-tooltip-hint')?.textContent).toContain('collapse')
    fireEvent.pointerMove(container.querySelector('.cap-seg.use:not(.other):not(.small)') as Element, { clientX: 50, clientY: 50 })
    expect(container.querySelector('.cap-tooltip-hint')).toBeNull()
  })

  it('clears all filters via onClearFilters', () => {
    const onClearFilters = vi.fn()
    const { container } = render(() => (
      <Topology
        nodes={nodes}
        edges={edges}
        search="web"
        {...base}
        onClearFilters={onClearFilters}
      />
    ))
    const clear = container.querySelector('.topology-clear') as HTMLButtonElement
    expect(clear).toBeTruthy()
    fireEvent.click(clear)
    expect(onClearFilters).toHaveBeenCalledOnce()
  })

  it('fades nodes not matching the search query', () => {
    const { container } = render(() => <Topology nodes={nodes} edges={edges} search="web" {...base} />)
    expect(faded(container)).toBe(1)
  })

  it('fades nodes not matching the health filter', () => {
    const { container } = render(() => <Topology nodes={nodes} edges={edges} search="" healthFilter="Degraded" {...base} />)
    expect(faded(container)).toBe(2)
  })

  it('combines the search with the health filter, also in a fold', () => {
    const pods: KNode[] = Array.from({ length: 8 }, (_, i) => ({ id: `p${i}`, kind: 'Pod', name: `web-${i}`, health: 'Healthy' }))
    const mixed: KNode[] = [
      { id: 'd', kind: 'Deployment', name: 'web', health: 'Degraded' },
      { id: 'x', kind: 'Deployment', name: 'api', health: 'Degraded' },
      ...pods,
    ]
    const owns: KEdge[] = [...pods.map((p): KEdge => ({ from: 'd', to: p.id, type: 'ownerReference' })), { from: 'x', to: 'd', type: 'ownerReference' }]
    const { container } = render(() => <Topology nodes={mixed} edges={owns} search="web" healthFilter="Degraded" {...base} />)
    expect([...container.querySelectorAll('.node:not(.faded) .node-name')].map((n) => n.textContent)).toEqual(['web'])
    expect(container.querySelector('.topology-matches')?.textContent).toBe('1 match')
    expect(container.querySelector('.collapse-pill-match')).toBeNull()
  })

  it('shows the resource count, switching to "M of N" when filtered', () => {
    const noFilter = render(() => <Topology nodes={nodes} edges={edges} search="" {...base} />)
    expect(noFilter.container.querySelector('.topology-count')?.textContent).toBe('3 resources')
    cleanup()
    // textContent includes the suffix for screen readers.
    const filtered = render(() => <Topology nodes={nodes} edges={edges} search="web" {...base} />)
    expect(filtered.container.querySelector('.topology-count')?.textContent).toBe('2 of 3 resources match')
  })

  it('count is the true match total over all nodes, so it agrees with the health pill (folded matches included)', () => {
    const { container } = render(() => (
      <Topology nodes={nodes} edges={edges} search="" {...base} healthFilter="Degraded" onHealthFilter={() => {}} />
    ))
    const pill = [...container.querySelectorAll('.topology-health-pills .legend-item')].find((p) => /Degraded/.test(p.textContent || ''))
    expect(pill?.querySelector('.legend-count')?.textContent).toBe('1')
    expect(container.querySelector('.topology-count')?.textContent).toBe('1 of 3 resources match')
  })

  it('does not claim "no resources match" while a match sits in a fold', () => {
    const pods: KNode[] = Array.from({ length: 8 }, (_, i) => ({ id: `p${i}`, kind: 'Pod', name: `web-${i}`, health: 'Healthy' }))
    const all: KNode[] = [{ id: 'd', kind: 'Deployment', name: 'web', health: 'Healthy' }, ...pods]
    const owns: KEdge[] = pods.map((p) => ({ from: 'd', to: p.id, type: 'ownerReference' }))
    const { container } = render(() => <Topology nodes={all} edges={owns} search="web-3" {...base} />)
    expect(container.querySelector('.collapse-pill-match')?.textContent).toContain('1 match')
    expect(container.querySelector('.topology-filtered-out')).toBeNull()
  })

  it('the filtered count is a frame-the-matches button; disabled at zero matches, absent unfiltered', () => {
    const noFilter = render(() => <Topology nodes={nodes} edges={edges} search="" {...base} />)
    expect(noFilter.container.querySelector('.topology-count-frame')).toBeNull()
    cleanup()
    const filtered = render(() => (
      <Topology nodes={nodes} edges={edges} search="" {...base} healthFilter="Degraded" onHealthFilter={() => {}} />
    ))
    const btn = filtered.container.querySelector('.topology-count-frame') as HTMLButtonElement
    expect(btn).toBeTruthy()
    expect(btn.disabled).toBe(false)
    cleanup()
    // No resource is Progressing.
    const none = render(() => (
      <Topology nodes={nodes} edges={edges} search="" {...base} healthFilter="Progressing" onHealthFilter={() => {}} />
    ))
    const btn2 = none.container.querySelector('.topology-count-frame') as HTMLButtonElement
    expect(btn2).toBeTruthy()
    expect(btn2.disabled).toBe(true)
  })

  it('fades a collapse pill that hides no filter match, keeping match-bearing pills bright (Contrast)', () => {
    // Six cards of one kind are enough to fold.
    const healthy: KNode[] = Array.from({ length: 6 }, (_, i) => ({ id: `h${i}`, kind: 'ConfigMap', name: `cm-${i}`, health: 'Healthy' }))
    const r1 = render(() => (
      <Topology nodes={healthy} edges={[]} search="" {...base} groupBy="kind" healthFilter="Degraded" onHealthFilter={() => {}} />
    ))
    const pill = r1.container.querySelector('.collapse-pill')
    expect(pill).toBeTruthy()
    expect(pill!.classList.contains('faded')).toBe(true)
    cleanup()

    const degraded: KNode[] = Array.from({ length: 6 }, (_, i) => ({ id: `d${i}`, kind: 'ConfigMap', name: `cm-${i}`, health: 'Degraded' }))
    const r2 = render(() => (
      <Topology nodes={degraded} edges={[]} search="" {...base} groupBy="kind" healthFilter="Degraded" onHealthFilter={() => {}} />
    ))
    const pill2 = r2.container.querySelector('.collapse-pill')
    expect(pill2).toBeTruthy()
    expect(pill2!.classList.contains('faded')).toBe(false)
    expect(pill2!.querySelector('.collapse-pill-match')?.textContent).toMatch(/match/)
  })

  it('badges a collapse pill that hides a non-healthy resource, even with no filter active', () => {
    // The pill hides cm-1 to cm-3.
    const mixed: KNode[] = Array.from({ length: 6 }, (_, i) => ({
      id: `cm${i}`,
      kind: 'ConfigMap',
      name: `cm-${i}`,
      health: i === 2 ? 'Degraded' : 'Healthy',
    }))
    const r1 = render(() => <Topology nodes={mixed} edges={[]} search="" {...base} groupBy="kind" />)
    const pill = r1.container.querySelector('.collapse-pill')!
    expect(pill).toBeTruthy()
    expect(pill.classList.contains('faded')).toBe(false)
    expect(r1.container.querySelector('.collapse-pill-match')).toBeNull()
    const trouble = r1.container.querySelector('.collapse-pill-trouble')!
    expect(trouble).toBeTruthy()
    expect(trouble.textContent).toMatch(/1 degraded/)
    expect((trouble as SVGElement).style.fill).toContain('degraded-text')
    expect(pill.getAttribute('aria-label')).toMatch(/1 needs attention/)
    cleanup()

    const healthy: KNode[] = Array.from({ length: 6 }, (_, i) => ({ id: `h${i}`, kind: 'ConfigMap', name: `cm-${i}`, health: 'Healthy' }))
    const r2 = render(() => <Topology nodes={healthy} edges={[]} search="" {...base} groupBy="kind" />)
    expect(r2.container.querySelector('.collapse-pill')).toBeTruthy()
    expect(r2.container.querySelector('.collapse-pill-trouble')).toBeNull()
  })

  it('marks the resource count as an atomic polite live region', () => {
    const { container } = render(() => <Topology nodes={nodes} edges={edges} search="" {...base} />)
    const count = container.querySelector('.topology-count')!
    expect(count.getAttribute('aria-live')).toBe('polite')
    expect(count.getAttribute('aria-atomic')).toBe('true')
  })

  it('calls onDeselect when a background click lands outside any card', () => {
    const onDeselect = vi.fn()
    const { container } = render(() => (
      <Topology nodes={nodes} edges={edges} search="" {...base} selectedId="1" onDeselect={onDeselect} />
    ))
    const svg = container.querySelector('.topology-svg')!
    fireEvent.pointerDown(svg, { clientX: 10, clientY: 10, pointerId: 1 })
    fireEvent.pointerUp(svg, { clientX: 10, clientY: 10, pointerId: 1 })
    expect(onDeselect).toHaveBeenCalledOnce()
  })

  it('pans with a middle-button drag', () => {
    stubViewport(800, 600)
    const { container } = render(() => <Topology nodes={nodes} edges={edges} search="" {...base} />)
    const svg = container.querySelector('.topology-svg')!
    const transform = () => svg.querySelector(':scope > g')!.getAttribute('transform')
    const before = transform()
    fireEvent.pointerDown(svg, { pointerId: 1, pointerType: 'mouse', button: 1, clientX: 300, clientY: 300 })
    fireEvent.pointerMove(svg, { pointerId: 1, pointerType: 'mouse', clientX: 260, clientY: 270 })
    expect(transform()).not.toBe(before)
  })

  it.each([1, 2])('ignores a background press with button %i', (button) => {
    const onDeselect = vi.fn()
    const { container } = render(() => (
      <Topology nodes={nodes} edges={edges} search="" {...base} selectedId="1" onDeselect={onDeselect} />
    ))
    const svg = container.querySelector('.topology-svg')!
    fireEvent.pointerDown(svg, { clientX: 10, clientY: 10, pointerId: 1, button })
    fireEvent.pointerUp(svg, { clientX: 10, clientY: 10, pointerId: 1, button })
    expect(onDeselect).not.toHaveBeenCalled()
  })

  it('lights only the selected node\'s DIRECT neighbours, fading the rest', () => {
    // Deployment 1 → ReplicaSet 2 → Pod 3, and an unrelated Pod 4.
    const chainNodes: KNode[] = [
      { id: '1', kind: 'Deployment', name: 'd', health: 'Healthy' },
      { id: '2', kind: 'ReplicaSet', name: 'rs', health: 'Healthy' },
      { id: '3', kind: 'Pod', name: 'p', health: 'Healthy' },
      { id: '4', kind: 'Pod', name: 'standalone', health: 'Healthy' },
    ]
    const chainEdges: KEdge[] = [
      { from: '1', to: '2', type: 'ownerReference' },
      { from: '2', to: '3', type: 'ownerReference' },
    ]
    const { container } = render(() => (
      <Topology nodes={chainNodes} edges={chainEdges} search="" {...base} selectedId="3" />
    ))
    expect(faded(container)).toBe(2)
  })

  it('pod→node is never spotlit — not even with the Disruption relationship on (it lives in the Nodes view)', () => {
    // No relationship category draws scheduledOn.
    const ns: KNode[] = [
      { id: '1', kind: 'Pod', name: 'web', health: 'Healthy' },
      { id: '2', kind: 'Node', name: 'host-1', health: 'Healthy' },
      { id: '3', kind: 'Pod', name: 'other', health: 'Healthy' },
    ]
    const es: KEdge[] = [{ from: '1', to: '2', type: 'scheduledOn' }]

    const ownership = render(() => (
      <Topology nodes={ns} edges={es} search="" {...base} relFilter={new Set<RelCategory>(['ownership'])} selectedId="1" />
    )).container
    expect(faded(ownership)).toBe(2)
    cleanup()

    // The id of the Disruption category is 'scheduling'.
    const disruption = render(() => (
      <Topology nodes={ns} edges={es} search="" {...base} relFilter={new Set<RelCategory>(['scheduling'])} selectedId="1" />
    )).container
    expect(faded(disruption)).toBe(2)
  })

  it('collapse pill: a bare selection shows no "N match" badge (empty search)', () => {
    // The selection lights all six Services, including the folded ones.
    const owner: KNode = { id: 'es', kind: 'Elasticsearch', name: 'main', health: 'Healthy' }
    const svcs: KNode[] = Array.from({ length: 6 }, (_, i) => ({ id: `svc-${i}`, kind: 'Service', name: `svc-${i}`, health: 'Healthy' as const }))
    const owns: KEdge[] = svcs.map((s) => ({ from: 'es', to: s.id, type: 'ownerReference' as const }))

    const empty = render(() => (
      <Topology nodes={[owner, ...svcs]} edges={owns} search="" {...base} selectedId="es" />
    )).container
    expect(empty.querySelector('.collapse-pill')).toBeTruthy() // the Services did fold
    expect(empty.querySelectorAll('.collapse-pill-match').length).toBe(0)

    const searched = render(() => (
      <Topology nodes={[owner, ...svcs]} edges={owns} search="svc" {...base} selectedId="es" />
    )).container
    expect(searched.querySelectorAll('.collapse-pill-match').length).toBeGreaterThan(0)
  })

  it('collapse pill is a keyboard-operable button (role/aria-label/aria-expanded + Enter/Space)', () => {
    const owner: KNode = { id: 'd', kind: 'Deployment', name: 'web', health: 'Healthy' }
    const pods: KNode[] = Array.from({ length: 8 }, (_, i) => ({ id: `p-${i}`, kind: 'Pod', name: `web-${i}`, health: 'Healthy' as const }))
    const owns: KEdge[] = pods.map((p) => ({ from: 'd', to: p.id, type: 'ownerReference' as const }))
    const { container } = render(() => <Topology nodes={[owner, ...pods]} edges={owns} search="" {...base} />)
    const pill = container.querySelector('.collapse-pill') as SVGGElement
    expect(pill).toBeTruthy()
    expect(pill.getAttribute('role')).toBe('button')
    expect(pill.getAttribute('tabindex')).toBe('0')
    expect(pill.getAttribute('aria-label')).toMatch(/^Show \d+ more Pods$/)
    expect(pill.getAttribute('aria-expanded')).toBe('false')
    const podCount = () => container.querySelectorAll('.node.kind-pod').length
    const pillExpanded = () => (container.querySelector('.collapse-pill') as SVGGElement).getAttribute('aria-expanded')
    const collapsed = podCount()
    pill.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', bubbles: true }))
    flush()
    expect(podCount()).toBeGreaterThan(collapsed)
    expect(pillExpanded()).toBe('true')
    ;(container.querySelector('.collapse-pill') as SVGGElement).dispatchEvent(new KeyboardEvent('keydown', { key: ' ', bubbles: true }))
    flush()
    expect(pillExpanded()).toBe('false')
  })

  it('search match count includes folded matches, not just on-canvas cards', () => {
    // The pill hides five of the nine matches.
    const owner: KNode = { id: 'd', kind: 'Deployment', name: 'web', health: 'Healthy' }
    const pods: KNode[] = Array.from({ length: 8 }, (_, i) => ({ id: `p-${i}`, kind: 'Pod', name: `web-${i}`, health: 'Healthy' as const }))
    const owns: KEdge[] = pods.map((p) => ({ from: 'd', to: p.id, type: 'ownerReference' as const }))
    const { container } = render(() => <Topology nodes={[owner, ...pods]} edges={owns} search="web" {...base} />)
    expect(container.querySelector('.collapse-pill')).toBeTruthy()
    expect(container.querySelector('.topology-matches')?.textContent).toMatch(/9 match/)
  })

  it('auto-expands the fold when navigation selects a hidden node (so it gets its .selected marker)', () => {
    const owner: KNode = { id: 'd', kind: 'Deployment', name: 'web', health: 'Healthy' }
    const pods: KNode[] = Array.from({ length: 8 }, (_, i) => ({ id: `p-${i}`, kind: 'Pod', name: `web-${i}`, health: 'Healthy' as const }))
    const owns: KEdge[] = pods.map((p) => ({ from: 'd', to: p.id, type: 'ownerReference' as const }))
    // p-3 is behind the pill.
    const { container } = render(() => <Topology nodes={[owner, ...pods]} edges={owns} search="" {...base} selectedId="p-3" />)
    // The card can shorten the name, so check only the suffix.
    const selected = container.querySelector('.node.selected .node-name')
    expect(selected).toBeTruthy()
    expect(selected?.textContent).toMatch(/-3$/)
  })

  it('accents the direct edge and fades the rest — direct-only focus', () => {
    // Deployment 1 → ReplicaSet 2 → Pod 3.
    const chainNodes: KNode[] = [
      { id: '1', kind: 'Deployment', name: 'd', health: 'Healthy' },
      { id: '2', kind: 'ReplicaSet', name: 'rs', health: 'Healthy' },
      { id: '3', kind: 'Pod', name: 'p', health: 'Healthy' },
    ]
    const chainEdges: KEdge[] = [
      { from: '1', to: '2', type: 'ownerReference' },
      { from: '2', to: '3', type: 'ownerReference' },
    ]
    const { container } = render(() => (
      <Topology nodes={chainNodes} edges={chainEdges} search="" {...base} selectedId="3" />
    ))
    const adjacent = [...container.querySelectorAll('.edges path.adjacent')]
    expect(adjacent.length).toBe(1)
    expect(adjacent[0].parentElement?.querySelector('title')?.textContent).toContain('owns Pod p')
    expect(container.querySelectorAll('.edges path.faded').length).toBe(1)
  })

  it('does NOT call onDeselect when a card click lands on a node', () => {
    const onDeselect = vi.fn()
    const { container } = render(() => (
      <Topology nodes={nodes} edges={edges} search="" {...base} selectedId="1" onDeselect={onDeselect} />
    ))
    const node = container.querySelector('g.node')!
    fireEvent.pointerDown(node, { clientX: 10, clientY: 10, pointerId: 1 })
    fireEvent.pointerUp(node, { clientX: 10, clientY: 10, pointerId: 1 })
    expect(onDeselect).not.toHaveBeenCalled()
  })

  it('Kind grouping: renders all 3 nodes in kind-grouped layout (groupBy=kind)', () => {
    const { container } = render(() => (
      <Topology nodes={nodes} edges={edges} search="" {...base} groupBy="kind" />
    ))
    expect(container.querySelectorAll('g.node').length).toBe(3)
  })

  it('parent-prefix name dedup applies only where the parent is visibly adjacent (the tree)', () => {
    const owned: KNode[] = [
      { id: 'rs', kind: 'ReplicaSet', name: 'api-7d9f', health: 'Healthy' },
      { id: 'po', kind: 'Pod', name: 'api-7d9f-2xkp', health: 'Healthy' },
    ]
    const ownEdges: KEdge[] = [{ from: 'rs', to: 'po', type: 'ownerReference' }]
    const rel = render(() => <Topology nodes={owned} edges={ownEdges} search="" {...base} groupBy="relationship" />)
    const relPod = [...rel.container.querySelectorAll('.node-name')].find((e) => /2xkp/.test(e.textContent ?? ''))
    expect(relPod?.textContent).toBe('…-2xkp')
    cleanup()
    const kind = render(() => <Topology nodes={owned} edges={ownEdges} search="" {...base} groupBy="kind" />)
    const kindPod = [...kind.container.querySelectorAll('.node-name')].find((e) => /2xkp/.test(e.textContent ?? ''))
    expect(kindPod?.textContent).toBe('api-7d9f-2xkp')
  })

  it('search match count + Enter-cycle respect the active kind filter', () => {
    const onSelect = vi.fn()
    const { container } = render(() => (
      <Topology
        nodes={nodes}
        edges={edges}
        search="web"
        {...base}
        onSelect={onSelect}
        kindFilter={new Set(['Pod'])}
        onKindFilter={() => {}}
      />
    ))
    expect(container.querySelector('.topology-matches')?.textContent).toMatch(/1 match/)
    const input = container.querySelector('.topology-search input') as HTMLInputElement
    fireEvent.keyDown(input, { key: 'Enter' })
    expect(onSelect).toHaveBeenCalledWith('2')
  })

  it('Kind grouping never renders relationship arrows, even with a resource selected', () => {
    const none = render(() => <Topology nodes={nodes} edges={edges} search="" {...base} groupBy="kind" />)
    expect(none.container.querySelectorAll('.edges > g').length).toBe(0)
    cleanup()
    const sel = render(() => (
      <Topology nodes={nodes} edges={edges} search="" {...base} groupBy="kind" selectedId="1" />
    ))
    expect(sel.container.querySelectorAll('.edges > g').length).toBe(0)
    expect(sel.container.querySelectorAll('g.node.faded').length).toBe(0)
  })

  it('relationship grouping shows edges even with no selection', () => {
    const { container } = render(() => <Topology nodes={nodes} edges={edges} search="" {...base} groupBy="relationship" />)
    expect(container.querySelectorAll('.edges > g').length).toBe(1)
  })

  it('Kind grouping: search still fades non-matching nodes', () => {
    const { container } = render(() => (
      <Topology nodes={nodes} edges={edges} search="web" {...base} groupBy="kind" />
    ))
    expect(faded(container)).toBe(1)
  })

  const cardByName = (c: Element, re: RegExp): SVGGElement | undefined =>
    [...c.querySelectorAll('g.node')].find((g) => re.test(g.querySelector('.node-name')?.textContent ?? '')) as
      | SVGGElement
      | undefined

  it('hovering a card previews its direct-neighbour spotlight (no selection)', () => {
    // web (1) owns web-abc (2). api-xyz (3) is unrelated.
    const { container } = render(() => <Topology nodes={nodes} edges={edges} search="" {...base} />)
    expect(faded(container)).toBe(0)
    const web = cardByName(container, /^web$/)!
    fireEvent.pointerEnter(web)
    expect(faded(container)).toBe(1)
    fireEvent.pointerLeave(web)
    expect(faded(container)).toBe(0)
  })

  it('an active selection overrides hover — the drawer owns the spotlight', () => {
    const { container } = render(() => <Topology nodes={nodes} edges={edges} search="" {...base} selectedId="1" />)
    expect(faded(container)).toBe(1)
    const api = cardByName(container, /api-xyz/)!
    expect(api.classList.contains('faded')).toBe(true)
    fireEvent.pointerEnter(api)
    expect(faded(container)).toBe(1)
    expect(api.classList.contains('faded')).toBe(true)
  })

  it('Kind grouping: hovering a card does not spotlight (no relationships drawn)', () => {
    const { container } = render(() => <Topology nodes={nodes} edges={edges} search="" {...base} groupBy="kind" />)
    fireEvent.pointerEnter(cardByName(container, /^web$/)!)
    expect(faded(container)).toBe(0)
  })

  it('hover accents a network edge but does NOT amplify its flow — only selection does', () => {
    const netNodes: KNode[] = [
      { id: 'svc', kind: 'Service', name: 'web', health: 'Healthy' },
      { id: 'pod', kind: 'Pod', name: 'web-abc', health: 'Healthy' },
    ]
    const netEdges: KEdge[] = [{ from: 'svc', to: 'pod', type: 'selects' }]
    const net = { ...base, relFilter: new Set<RelCategory>(['network']) }

    const sel = render(() => <Topology nodes={netNodes} edges={netEdges} search="" {...net} selectedId="svc" />)
    expect(sel.container.querySelectorAll('.edges path.flow.flow-lit').length).toBe(1)
    expect(sel.container.querySelectorAll('.edges path.adjacent').length).toBe(1)
    cleanup()

    const hov = render(() => <Topology nodes={netNodes} edges={netEdges} search="" {...net} />)
    fireEvent.pointerEnter(cardByName(hov.container, /^web$/)!)
    expect(hov.container.querySelectorAll('.edges path.adjacent').length).toBe(1)
    expect(hov.container.querySelectorAll('.edges path.flow.flow-lit').length).toBe(0)
  })

  it('halos both endpoint cards while an edge is hovered', () => {
    const { container } = render(() => <Topology nodes={nodes} edges={edges} search="" {...base} />)
    const edgeG = container.querySelector('.edges > g') as SVGGElement
    expect(edgeG).toBeTruthy()
    expect(container.querySelectorAll('.node.target').length).toBe(0)
    fireEvent.pointerEnter(edgeG)
    const lit = [...container.querySelectorAll('.node.target')]
    expect(lit.length).toBe(2)
    fireEvent.pointerLeave(edgeG)
    expect(container.querySelectorAll('.node.target').length).toBe(0)
  })

  describe('relationships-hidden hint', () => {
    const emptyRels = () => new Set<RelCategory>()
    it('shows when grouping by relationship with no relationships selected and edges exist', () => {
      const { container } = render(() => (
        <Topology nodes={nodes} edges={edges} search="" {...base} groupBy="relationship" relFilter={emptyRels()} onRelFilter={() => {}} />
      ))
      const hint = container.querySelector('.topology-rels-hidden')
      expect(hint).toBeTruthy()
      expect(hint!.textContent).toContain('Relationships hidden')
    })
    it('hides once a relationship category is selected', () => {
      const { container } = render(() => (
        <Topology nodes={nodes} edges={edges} search="" {...base} groupBy="relationship" relFilter={new Set<RelCategory>(['ownership'])} />
      ))
      expect(container.querySelector('.topology-rels-hidden')).toBeNull()
    })
    it('stays hidden when no relationships exist to toggle (the disconnection is real, not filtered)', () => {
      const { container } = render(() => (
        <Topology nodes={nodes} edges={[]} search="" {...base} groupBy="relationship" relFilter={emptyRels()} onRelFilter={() => {}} />
      ))
      expect(container.querySelector('.topology-rels-hidden')).toBeNull()
    })
    it('is absent in the kind grouping (edges are never drawn there)', () => {
      const { container } = render(() => (
        <Topology nodes={nodes} edges={edges} search="" {...base} groupBy="kind" relFilter={emptyRels()} kindFilter={new Set<string>()} onKindFilter={() => {}} />
      ))
      expect(container.querySelector('.topology-rels-hidden')).toBeNull()
    })
    it('the show-ownership action requests the ownership category', () => {
      let requested: RelCategory | null = null
      const { container } = render(() => (
        <Topology nodes={nodes} edges={edges} search="" {...base} groupBy="relationship" relFilter={emptyRels()} onRelFilter={(c) => (requested = c)} />
      ))
      fireEvent.click(container.querySelector('.topology-rels-hidden button')!)
      expect(requested).toBe('ownership')
    })
  })

  describe('orphaned resources', () => {
    // web and web-abc are the tree. lonely and broken have no edge.
    const orphNodes: KNode[] = [
      { id: '1', kind: 'Deployment', name: 'web', health: 'Healthy' },
      { id: '2', kind: 'Pod', name: 'web-abc', health: 'Healthy' },
      { id: '3', kind: 'Pod', name: 'lonely', health: 'Healthy' },
      { id: '4', kind: 'Pod', name: 'broken', health: 'Degraded' },
    ]
    const orphEdges: KEdge[] = [{ from: '1', to: '2', type: 'ownerReference' }]
    const hiddenBase = { ...base, showOrphaned: false }

    it('hides orphaned resources by default, drawing only the connected tree', () => {
      const { container } = render(() => <Topology nodes={orphNodes} edges={orphEdges} search="" {...hiddenBase} />)
      const names = [...container.querySelectorAll('.node-name')].map((e) => e.textContent)
      expect(container.querySelectorAll('g.node').length).toBe(2)
      expect(names.some((n) => /lonely/.test(n ?? ''))).toBe(false)
      expect(names.some((n) => /broken/.test(n ?? ''))).toBe(false)
    })

    it('reveals every orphan when Show orphaned is on', () => {
      const { container } = render(() => <Topology nodes={orphNodes} edges={orphEdges} search="" {...base} />)
      expect(container.querySelectorAll('g.node').length).toBe(4)
    })

    it('the Show-orphaned checkbox badges the hidden orphan count and toggles the handler', () => {
      const onShowOrphaned = vi.fn()
      const { container } = render(() => (
        <Topology nodes={orphNodes} edges={orphEdges} search="" {...hiddenBase} onShowOrphaned={onShowOrphaned} />
      ))
      openFilters(container)
      const box = container.querySelector('.toolbar-checkbox') as HTMLLabelElement
      expect(box).toBeTruthy()
      expect(box.querySelector('.toolbar-checkbox-count')?.textContent).toBe('2') // lonely and broken
      const input = box.querySelector('input') as HTMLInputElement
      expect(input.checked).toBe(false)
      fireEvent.click(input)
      expect(onShowOrphaned).toHaveBeenCalledWith(true)
    })

    it('the checkbox appears only in the relationship grouping', () => {
      const rel = render(() => <Topology nodes={orphNodes} edges={orphEdges} search="" {...hiddenBase} groupBy="relationship" onShowOrphaned={() => {}} />)
      openFilters(rel.container)
      expect(rel.container.querySelector('.toolbar-checkbox')).toBeTruthy()
      cleanup()
      const kind = render(() => <Topology nodes={orphNodes} edges={orphEdges} search="" {...hiddenBase} groupBy="kind" onShowOrphaned={() => {}} />)
      openFilters(kind.container)
      expect(kind.container.querySelector('.toolbar-checkbox')).toBeNull()
    })

    it('the Degraded health pill counts orphans even while they are hidden; other states do not', () => {
      const { container } = render(() => (
        <Topology nodes={orphNodes} edges={orphEdges} search="" {...hiddenBase} onHealthFilter={() => {}} />
      ))
      const counts = Object.fromEntries(
        [...container.querySelectorAll('.topology-health-pills .legend-item')].map((p) => [
          p.textContent?.replace(/\d+$/, '').trim(),
          p.querySelector('.legend-count')?.textContent,
        ]),
      )
      // The hidden orphan 'lonely' does not count, but the Degraded orphan 'broken' does.
      expect(counts).toEqual({ Healthy: '2', Degraded: '1' })
      expect(container.querySelectorAll('g.node').length).toBe(2)
    })

    it('clicking the Degraded filter reveals degraded orphans (smoother triage)', () => {
      const { container } = render(() => (
        <Topology nodes={orphNodes} edges={orphEdges} search="" {...hiddenBase} healthFilter="Degraded" onHealthFilter={() => {}} />
      ))
      const names = [...container.querySelectorAll('.node-name')].map((e) => e.textContent)
      expect(names.some((n) => /broken/.test(n ?? ''))).toBe(true)
      expect(names.some((n) => /lonely/.test(n ?? ''))).toBe(false)
      const broken = [...container.querySelectorAll('g.node')].find((g) => /broken/.test(g.textContent ?? ''))
      expect(broken?.classList.contains('faded')).toBe(false)
    })

    it('an all-orphan namespace shows a reveal prompt instead of a blank canvas', () => {
      const loose: KNode[] = [
        { id: 'a', kind: 'ConfigMap', name: 'cm-a', health: 'Healthy' },
        { id: 'b', kind: 'Secret', name: 'sec-b', health: 'Healthy' },
      ]
      const { container } = render(() => (
        <Topology nodes={loose} edges={[]} search="" {...hiddenBase} onShowOrphaned={() => {}} />
      ))
      expect(container.querySelectorAll('g.node').length).toBe(0)
      const overlay = container.querySelector('.topology-filtered-out')
      expect(overlay?.textContent).toMatch(/unconnected/)
      expect(overlay?.querySelector('button')?.textContent).toMatch(/show orphaned/i)
    })

    it('a freshly-created namespace says "empty" plainly instead of the unconnected riddle', () => {
      const fresh: KNode[] = [{ id: 'sa', kind: 'ServiceAccount', name: 'default', health: 'Healthy' }]
      const { container } = render(() => (
        <Topology nodes={fresh} edges={[]} search="" {...hiddenBase} onShowOrphaned={() => {}} />
      ))
      const overlay = container.querySelector('.topology-filtered-out')
      expect(overlay?.textContent).toMatch(/namespace is empty/)
      expect(overlay?.textContent).not.toMatch(/unconnected/)
      expect(overlay?.querySelector('button')?.textContent).toMatch(/show orphaned/i)
    })

    const sectionNodes: KNode[] = [
      { id: '1', kind: 'Deployment', name: 'web', health: 'Healthy' },
      { id: '2', kind: 'Pod', name: 'web-abc', health: 'Healthy' },
      { id: 'cm', kind: 'ConfigMap', name: 'cfg', health: 'Healthy' },
      { id: 'sec', kind: 'Secret', name: 'tls', health: 'Healthy' },
    ]
    const sectionEdges: KEdge[] = [{ from: '1', to: '2', type: 'ownerReference' }]

    it('renders orphans as kind-grouped boxes (bands) for ONLY the orphan kinds, with a section caption', () => {
      const { container } = render(() => (
        <Topology nodes={sectionNodes} edges={sectionEdges} search="" {...base} onKindFilter={() => {}} kindFilter={new Set<string>()} />
      ))
      const banded = [...container.querySelectorAll('.kind-group-label')].map((e) => e.textContent?.replace(/\d+$/, '').trim())
      expect(banded.sort()).toEqual(['ConfigMap', 'Secret'])
      expect(container.querySelector('.orphan-section-head')?.textContent).toMatch(/Orphaned/i)
    })

    it('draws no kind bands or caption while orphans are hidden (default)', () => {
      const { container } = render(() => (
        <Topology nodes={sectionNodes} edges={sectionEdges} search="" {...hiddenBase} onKindFilter={() => {}} kindFilter={new Set<string>()} />
      ))
      expect(container.querySelector('.kind-group-label')).toBeNull()
      expect(container.querySelector('.orphan-section-head')).toBeNull()
    })

    it('a revealed Degraded orphan lands in its own kind band (triage)', () => {
      const withDeg: KNode[] = [
        { id: '1', kind: 'Deployment', name: 'web', health: 'Healthy' },
        { id: '2', kind: 'Pod', name: 'web-abc', health: 'Healthy' },
        { id: 'cr', kind: 'CronJob', name: 'nightly', health: 'Degraded' },
      ]
      const { container } = render(() => (
        <Topology nodes={withDeg} edges={sectionEdges} search="" {...hiddenBase} healthFilter="Degraded" onHealthFilter={() => {}} />
      ))
      const banded = [...container.querySelectorAll('.kind-group-label')].map((e) => e.textContent?.replace(/\d+$/, '').trim())
      expect(banded).toEqual(['CronJob'])
    })
  })
})

describe('status-only updates in the relationship view', () => {
  const mount = (healthFilter: 'Degraded' | null) => {
    const [live, setLive] = createStore<KNode[]>([
      { id: 'rs', kind: 'ReplicaSet', name: 'web', health: 'Healthy' },
      ...Array.from({ length: 6 }, (_, i) => ({ id: `p${i}`, kind: 'Pod', name: `web-${i}`, health: 'Healthy' as const })),
    ])
    const owns: KEdge[] = live.slice(1).map((p) => ({ from: 'rs', to: p.id, type: 'ownerReference' }))
    const { container } = render(() => <Topology {...base} nodes={live} edges={owns} search="" healthFilter={healthFilter} />)
    const degrade = (id: string) => {
      setLive((nodes) => {
        Object.assign(nodes.find((n) => n.id === id)!, { health: 'Degraded', status: 'CrashLoopBackOff' })
      })
      flush()
    }
    return { container, degrade }
  }

  it('repaints cards and folds without laying the graph out again', () => {
    const { container, degrade } = mount(null)
    const layout = vi.spyOn(dagre, 'layout')

    degrade('p0') // visible
    expect(container.querySelector('g.node.h-degraded .node-status')!.textContent).toBe('CrashLoopBackOff')
    expect(container.querySelector('.collapse-pill-trouble')).toBeNull()
    degrade('p2') // behind the pill
    expect(container.querySelector('.collapse-pill-trouble')).not.toBeNull()
    expect(layout).not.toHaveBeenCalled()
  })

  it('surfaces a folded resource that starts to match the health filter', () => {
    const { container, degrade } = mount('Degraded')
    expect(container.querySelectorAll('g.node.h-degraded')).toHaveLength(0)
    degrade('p2')
    expect(container.querySelectorAll('g.node.h-degraded')).toHaveLength(1)
  })
})
