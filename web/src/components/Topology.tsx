import { createEffect, createMemo, createSignal, For, onCleanup, onFlush, onSettled, Show, untrack } from 'solid-js'
import {
  connGroups,
  kindGroups,
  layoutGraphByKind,
  layoutGraphWithOrphans,
  withLiveNodes,
  type OrphanLayout,
} from '../layout'
import { layoutGraphByCapacity, type CapRow, type CapacityLayout } from '../capacityLayout'
import type { CapResource } from '../resource'
import { useNow } from '../clock'
import { isDashedEdge, edgePath, edgeTitle } from '../edgeRender'
import CapacityView from './CapacityView'
import { createCamera, MIN_FIT_SCALE } from './topology/camera'
import CanvasEmpty from './topology/CanvasEmpty'
import CollapsePill from './topology/CollapsePill'
import Toolbar from './topology/Toolbar'
import { createCapacityHover } from './topology/capacityHover'
import { autoExpandSelection, createExpandedClusters } from './topology/collapseState'
import { createExitAnimation } from './topology/exitAnimation'
import { createSpotlight } from './topology/spotlight'
import { HEALTH_ORDER, healthColor, healthTextColor } from '../health'
import { kindStats as computeKindStats } from '../kindStats'
import { orderedForNav } from '../nav'
import { cardKindLabel, cardName, cardStatus, cardTitle, prefixParentNames } from '../names'
import { nodeMatches } from '../search'
import { kindIcon } from '../icons'
import { relativeAge } from '../time'
import { projectEdges, REL_CATEGORIES, relCategoriesPresent } from '../relationships'
import { selectionMaxScale } from '../viewport'
import { scrollEdges, type ScrollEdges } from '../scrollEdges'
import { CLUSTER_SCOPE } from '../api'
import type { Capacity, Health, KEdge, KNode, RelCategory } from '../types'

const EMPTY_RELS: ReadonlySet<RelCategory> = new Set()
const EMPTY_IDS: ReadonlySet<string> = new Set()

// Only these edges carry traffic, so only these get the animated flow.
const NETWORK_EDGE_TYPES = new Set(REL_CATEGORIES.find((c) => c.id === 'network')?.edges ?? [])

interface Props {
  nodes: KNode[]
  edges: KEdge[]
  selectedId: string | null
  healthFilter?: import('../types').Health | null
  // Empty or null shows all kinds.
  kindFilter?: Set<string> | null
  // `solo` replaces the filter with this kind.
  onKindFilter?: (k: string, solo?: boolean) => void
  onHealthFilter?: (h: Health | null) => void
  connected: boolean
  // The stream failed. While kd is still connecting, both this and `connected` are false.
  offline?: boolean
  // The namespace list loaded but is empty, so this account has no read access.
  noAccess?: boolean
  // The contexts request returned 401 or 403, so nothing else can load.
  authFailed?: boolean
  // Why the server could not build the cache of this context.
  offlineReason?: string
  groupBy?: import('../types').GroupBy
  onGroupBy?: (g: import('../types').GroupBy) => void
  capResource?: CapResource
  onCapResource?: (r: CapResource) => void
  relFilter?: ReadonlySet<RelCategory>
  onRelFilter?: (c: RelCategory, solo?: boolean) => void
  showOrphaned?: boolean
  onShowOrphaned?: (v: boolean) => void
  onClearFilters?: () => void
  // The current cluster and namespace.
  scope?: string
  // Holds the Pods of all namespaces. Null before the first `capacity` event.
  capacity?: Capacity | null
  // Empty or CLUSTER_SCOPE means all namespaces.
  namespace?: string
  search: string
  onSearch: (q: string) => void
  searchRef?: (el: HTMLInputElement) => void
  onSelect: (id: string) => void
  onDeselect?: () => void
}

// px at scale 1.
const GRID_MINOR = 26
const GRID_MAJOR = 130

export default function Topology(props: Props) {
  const { expandedClusters, setExpandedClusters, toggleCluster } = createExpandedClusters()

  const capResource = (): CapResource => props.capResource ?? 'cpu'
  const setCapResource = (r: CapResource) => props.onCapResource?.(r)

  const displayEdges = createMemo(() => projectEdges(props.edges, props.relFilter ?? EMPTY_RELS))

  // undefined means the relationship view.
  const isRelGrouping = () => props.groupBy !== 'kind' && props.groupBy !== 'nodes'
  const orphanIds = createMemo(() => {
    if (!isRelGrouping()) return EMPTY_IDS
    const touched = new Set<string>()
    for (const e of displayEdges()) (touched.add(e.from), touched.add(e.to))
    const s = new Set<string>()
    for (const n of props.nodes) if (!touched.has(n.id)) s.add(n.id)
    return s
  })
  // A Degraded orphan stays visible under the Degraded filter, so that the filter finds every broken
  // resource.
  const visibleNodes = createMemo(() => {
    if (!isRelGrouping() || props.showOrphaned) return props.nodes
    const orph = orphanIds()
    if (orph.size === 0) return props.nodes
    const keepDegraded = props.healthFilter === 'Degraded'
    return props.nodes.filter((n) => !orph.has(n.id) || (keepDegraded && n.health === 'Degraded'))
  })

  // The layout gets identities only, so that a status patch does not run Dagre again.
  const liveNodes = createMemo(() => new Map(props.nodes.map((n) => [n.id, n])))
  const relGeometry = createMemo(() => {
    if (!isRelGrouping()) return null
    const orph = orphanIds()
    const connected: KNode[] = []
    const orphans: KNode[] = []
    for (const n of visibleNodes()) (orph.has(n.id) ? orphans : connected).push({ id: n.id, kind: n.kind, name: n.name } as KNode)
    const hf = props.healthFilter
    const prioritize = hf ? (n: KNode) => liveNodes().get(n.id)?.health === hf : undefined
    return layoutGraphWithOrphans(connected, orphans, displayEdges(), expandedClusters(), prioritize)
  })

  const layout = createMemo(() => {
    if (props.groupBy === 'kind') {
      const hf = props.healthFilter
      return layoutGraphByKind(props.nodes, expandedClusters(), hf ? (n) => n.health === hf : undefined)
    }
    if (props.groupBy === 'nodes')
      return layoutGraphByCapacity(props.capacity?.nodes ?? [], props.capacity?.usage?.items, capResource(), props.namespace ?? '', expandedClusters())
    return withLiveNodes(relGeometry()!, liveNodes())
  })
  autoExpandSelection({ selectedId: () => props.selectedId, layoutNodes: () => layout().nodes, setExpandedClusters })
  const groups = createMemo(() => {
    if (props.groupBy === 'kind') return kindGroups(layout())
    if (isRelGrouping()) return (layout() as OrphanLayout).orphanGroups ?? []
    return []
  })
  const orphanSection = createMemo(() => {
    if (props.groupBy === 'kind' || !isRelGrouping()) return null
    const g = groups()
    if (g.length === 0) return null
    const x = Math.min(...g.map((r) => r.x))
    const y = Math.min(...g.map((r) => r.y))
    const right = Math.max(...g.map((r) => r.x + r.width))
    return { x, y, width: right - x }
  })
  // The cast is safe, because layout() returns a CapacityLayout for 'nodes'.
  const capRows = createMemo<CapRow[]>(() => (props.groupBy === 'nodes' ? (layout() as CapacityLayout).rows : []))
  const capInfo = createMemo(() => layout() as CapacityLayout)
  const capRowFor = (id: string | null) => {
    if (props.groupBy !== 'nodes' || !id) return undefined
    return capRows().find((r) => r.node?.id === id || r.allPodIds.includes(id))
  }
  const capBulletFitBoxFor = (row: CapRow, id: string) => {
    if (!row.expanded) return null
    const bullet = row.bullets.find((b) => b.node.id === id)
    const box = bullet?.box
    if (!bullet || !box) return null
    return { x: box.x, y: box.y, width: bullet.focusW ?? box.width, height: box.height }
  }
  // Not related(): its edges come from the namespace graph, but this view shows the whole cluster.
  const capRowBoxFor = (id: string | null) => {
    const row = capRowFor(id)
    if (!row) return null
    return { x: row.x + row.width / 2, y: row.y + row.height / 2, width: row.width, height: row.height }
  }
  // Waits for the flush, because capRows() holds the old geometry until then.
  const toggleCapRow = (host: string) => {
    toggleCluster(`host:${host}`)
    onFlush(() => {
      const r = capRows().find((row) => row.host === host)
      if (!r) return
      if (expandedClusters().has(`host:${host}`)) fitCapRowExpanded(r)
      else fitCapBox({ x: r.x, y: r.y, width: r.width, height: r.height })
    })
  }
  // Fit the width and start at the top. Fitting the full height makes the bars too thin to read.
  const fitCapRowExpanded = (r: { x: number; y: number; width: number; height: number }) => {
    if (!svg) return
    const center = { x: r.x + r.width / 2, y: r.y + r.height / 2, width: r.width, height: r.height }
    const target = fitNodeSetFloored([center], 1.2, { x: center.x, y: r.y })
    cancelAnimationFrame(selFitFrame)
    selFitFrame = requestAnimationFrame(() => animateTo(target))
  }
  const fitCapBox = (b: { x: number; y: number; width: number; height: number }) => {
    if (!svg) return
    const center = { x: b.x + b.width / 2, y: b.y + b.height / 2, width: b.width, height: b.height }
    cancelAnimationFrame(selFitFrame)
    selFitFrame = requestAnimationFrame(() => animateTo(fitNodeSet([center], selectionMaxScale)))
  }
  // The other views already draw a box around each group.
  const connFrames = createMemo(() =>
    props.groupBy !== 'kind' && props.groupBy !== 'nodes' ? connGroups(layout()) : [],
  )
  const emptyHint = () => {
    if (props.groupBy === 'nodes') return 'Pods grouped by the node they run on'
    if (props.groupBy === 'kind') return 'Every resource grouped by kind'
    const rels = [...(props.relFilter ?? EMPTY_RELS)]
    if (rels.length === 0) return 'No relationships selected — toggle one in the toolbar above'
    const labels = REL_CATEGORIES.filter((c) => rels.includes(c.id)).map((c) => c.label)
    return `Showing ${labels.join(', ')} relationships`
  }
  const relChips = createMemo(() => {
    const present = relCategoriesPresent(props.edges)
    return REL_CATEGORIES.filter((c) => present.has(c.id)).map((c) => {
      const types = new Set(c.edges)
      return { ...c, count: props.edges.filter((e) => types.has(e.type)).length }
    })
  })
  const { exitingIds, renderNodes } = createExitAnimation({ layoutNodes: () => layout().nodes, groupBy: () => props.groupBy })

  const ownerName = createMemo(() => prefixParentNames(props.nodes, props.edges))

  const now = useNow
  const ageOf = (n: KNode) => (n.createdAt ? relativeAge(n.createdAt, now()) : '')
  const rightBadge = (n: KNode) => {
    const r = n.restarts ?? 0
    const age = ageOf(n)
    if (r > 0 && age) return `↻${r} · ${age}`
    if (r > 0) return `↻${r}`
    return age
  }
  // Only the tree shows a parent beside its child. Elsewhere, a shortened name hides which app a Pod
  // belongs to.
  const label = (n: KNode) => cardName(n.name, props.groupBy === 'relationship' ? ownerName().get(n.id) : undefined)

  const query = () => props.search
  const setQuery = (q: string) => props.onSearch(q)
  // Declared before createSpotlight, because a memo there reads it immediately.
  const [hoveredNodeId, setHoveredNodeId] = createSignal<string | null>(null)
  const { related, matches, matchOrdered, matchPos, activeKinds, nodeFaded, nodeById, edgeFaded, edgeAdjacent, edgeFlowLit } = createSpotlight({
    nodes: () => props.nodes,
    visibleNodes,
    displayEdges,
    layoutNodes: () => layout().nodes,
    selectedId: () => props.selectedId,
    query,
    kindFilter: () => props.kindFilter,
    healthFilter: () => props.healthFilter,
    hoverId: () => hoveredNodeId(),
    groupBy: () => props.groupBy,
  })
  // The Nodes view draws only these, so its counts must not use props.nodes.
  const capacityShown = createMemo(() => {
    const ns = props.namespace ?? ''
    const clusterScope = ns === '' || ns === CLUSTER_SCOPE
    return (props.capacity?.nodes ?? []).filter(
      (n) => n.kind === 'Node' || (n.kind === 'Pod' && (clusterScope || n.namespace === ns)),
    )
  })
  const shownPods = createMemo(() => capacityShown().filter((n) => n.kind === 'Pod'))
  // Counts folded matches too, so that this agrees with the health and kind counts.
  const filterMatchCount = createMemo(() => {
    const q = query().trim()
    const hf = props.healthFilter
    const ak = activeKinds()
    const pool = props.groupBy === 'nodes' ? shownPods() : visibleNodes()
    return pool.filter(
      (n) => (!q || nodeMatches(n, q)) && (!hf || n.health === hf) && (!ak || ak.has(n.kind)),
    ).length
  })
  // Chips are in order of count, not health, so that a status change does not move them.
  const kindStats = createMemo(() => computeKindStats(layout().nodes))
  const kindChips = createMemo(() =>
    [...kindStats().entries()]
      .sort((a, b) => b[1].count - a[1].count || a[0].localeCompare(b[0]))
      .map(([k, s]) => ({ kind: k, count: s.count, worst: s.worst })),
  )
  const healthStats = createMemo(() => {
    const c = {} as Record<Health, number>
    if (props.groupBy === 'nodes') {
      for (const n of capacityShown()) c[n.health] = (c[n.health] ?? 0) + 1
      return c
    }
    // Degraded also counts hidden orphans, so that the pill shows trouble that is not on the canvas.
    const hideOrph = isRelGrouping() && !props.showOrphaned
    for (const n of props.nodes) {
      if (hideOrph && n.health !== 'Degraded' && orphanIds().has(n.id)) continue
      c[n.health] = (c[n.health] ?? 0) + 1
    }
    return c
  })
  const shownHealth = createMemo(() => HEALTH_ORDER.filter((h) => healthStats()[h]))
  const { capTip, setCapTip, showTip, setCapHover, capRowFaded, capSegFaded, capAggFaded } = createCapacityHover({
    capacityNodes: () => props.capacity?.nodes ?? [],
    nodeFaded,
    selectedId: () => props.selectedId,
    matches,
    healthFilter: () => props.healthFilter,
  })
  const [hoverEnds, setHoverEnds] = createSignal<{ from: string; to: string } | null>(null)
  const edgeEndpoint = (id: string) => {
    const h = hoverEnds()
    return !!h && (h.from === id || h.to === id)
  }
  let svg: SVGSVGElement | undefined
  let toolbarEl: HTMLDivElement | undefined
  const {
    scale, tx, ty, animating, animateTo, snapTo, reclamp,
    fitNodeSet, fitNodeSetFloored, fitLit,
    onWheel, onPointerDown, onPointerMove, onPointerUp,
  } = createCamera({
    layout,
    svg: () => svg,
    toolbar: () => toolbarEl,
    onClick: (target) => {
      if (props.selectedId && isBackgroundClick(target)) props.onDeselect?.()
    },
  })
  const layoutBox = (l: { width: number; height: number }) => ({ x: l.width / 2, y: l.height / 2, width: l.width, height: l.height })
  // macOS hides the scrollbar, so the row fades at each edge that has more chips.
  let kindsRowEl: HTMLDivElement | undefined
  const [kindsEdges, setKindsEdges] = createSignal<ScrollEdges>({ l: false, r: false })
  const updateKindsEdges = () => {
    const el = kindsRowEl
    if (el) setKindsEdges(scrollEdges(el.scrollLeft, el.scrollWidth, el.clientWidth))
  }
  createEffect(kindChips, () => updateKindsEdges())
  let selFitFrame = 0
  // The drawer mounts a frame or two after the selection and shrinks the canvas. An earlier fit would
  // put the selection partly under the drawer, so the ResizeObserver runs it.
  let pendingSelFit = false
  const runSelFit = () => {
    if (!pendingSelFit || !svg) return
    // At full width, the drawer has not opened yet.
    const mainW = svg.closest('.main')?.clientWidth
    if (mainW != null && svg.getBoundingClientRect().width >= mainW - 1) return
    pendingSelFit = false
    // Read here, because a fold that hides the selection opens one flush after the selection changes.
    const inSet = layout().nodes.filter((n) => related()?.nodes.has(n.id))
    if (inSet.length === 0) {
      if (!animating()) reclamp()
      return
    }
    // The floor can cut off a large subtree, so keep the selected card in the center.
    const sel = inSet.find((n) => n.id === props.selectedId)
    animateTo(fitNodeSetFloored(inSet, selectionMaxScale, sel ? { x: sel.x, y: sel.y } : undefined))
  }
  let cardClickTimer: ReturnType<typeof setTimeout> | undefined // a deselect that a double-click can cancel
  onCleanup(() => {
    cancelAnimationFrame(selFitFrame)
    clearTimeout(cardClickTimer)
  })

  let fitScope = 'init'
  let layoutKey = 'init'
  let pendingFit = true
  let firstFit = true
  // After a scope change, the old graph stays until the store resets, so wait for an empty layout. A new
  // arrangement uses the same graph and gets no empty layout, so it must not wait.
  let freshData = true
  const relKey = () => [...(props.relFilter ?? EMPTY_RELS)].sort().join(',')
  const arrangement = () => `${props.groupBy ?? ''}|${relKey()}|${props.showOrphaned ? 'o' : ''}`
  createEffect(() => [layout(), props.scope ?? '', arrangement()] as const, ([l, scope, lk]) => {
    if (scope !== fitScope) {
      fitScope = scope
      layoutKey = lk
      pendingFit = true
      freshData = false
    } else if (lk !== layoutKey) {
      layoutKey = lk
      pendingFit = true
      freshData = true
    }
    if (!svg) return
    if (l.width === 0) {
      freshData = true
      return
    }
    if (!pendingFit || !freshData) return
    // A selection frames itself, except in the Kind view. So a link with a selection still needs the first fit.
    if (!firstFit && untrack(() => props.selectedId)) {
      pendingFit = false
      return
    }
    pendingFit = false
    // Fits the width, so that a tall tree stays readable and continues below the canvas.
    untrack(() => {
      const target = fitNodeSetFloored([layoutBox(l)], 1.4, { x: 0, y: 0 })
      if (firstFit) snapTo(target)
      else animateTo(target)
    })
    firstFit = false
  })

  // On a resize, keep the zoom and only move the graph back into view. jsdom has no ResizeObserver.
  onSettled(() => {
    if (!svg || typeof ResizeObserver === 'undefined') return
    let rafId = 0
    const ro = new ResizeObserver(() => {
      if (rafId) cancelAnimationFrame(rafId)
      rafId = requestAnimationFrame(() => {
        rafId = 0
        updateKindsEdges()
        if (!svg) return
        if (pendingSelFit) {
          runSelFit()
          return
        }
        // An animation already clamps each frame. Stopping it can leave the selected card off-screen.
        if (!animating()) reclamp()
      })
    })
    ro.observe(svg)
    if (toolbarEl) ro.observe(toolbarEl)
    return () => {
      if (rafId) cancelAnimationFrame(rafId)
      ro.disconnect()
    }
  })

  createEffect(
    () => props.selectedId,
    (id) =>
      // One fit per selection: a later layout must not run it again.
      untrack(() => {
        if (!svg) return
        if (layout().width === 0) return
        if (!id) {
          pendingSelFit = false // a late fit must not move the view that the user left
          return
        }
        const capRow = capRowFor(id)
        if (capRow) {
          const podBox = capBulletFitBoxFor(capRow, id)
          if (podBox) {
            fitCapBox(podBox)
          } else if (expandedClusters().has(`host:${capRow.host}`)) {
            fitCapRowExpanded(capRow)
          } else {
            fitCapBox({ x: capRow.x, y: capRow.y, width: capRow.width, height: capRow.height })
          }
          return
        }
        if (!related()) return
        // Opening the drawer changes the canvas width, so runSelFit can wait for the resize.
        pendingSelFit = true
        cancelAnimationFrame(selFitFrame)
        selFitFrame = requestAnimationFrame(runSelFit)
      }),
    { defer: true },
  )

  // Only for the health and kind filters. Search and stream updates must not move the camera.
  const filterKey = () =>
    `${props.healthFilter ?? ''}|${[...(props.kindFilter ?? [])].sort().join(',')}`
  createEffect(
    filterKey,
    () => untrack(() => {
      if (!svg || props.selectedId) return
      if (!props.healthFilter && !activeKinds()) return
      const l = layout()
      if (l.width === 0) return
      const lit = l.nodes.filter((n) => !nodeFaded(n))
      if (lit.length === 0) return
      const target = fitLit(lit)
      if (target.scale < MIN_FIT_SCALE) {
        // The matches are too far apart to read together, so show the worst one.
        const litIds = new Set(lit.map((n) => n.id))
        const worst = orderedForNav(props.nodes.filter((n) => litIds.has(n.id)))[0]
        const ln = worst && lit.find((n) => n.id === worst.id)
        if (!ln) return
        const one = fitNodeSet([ln], selectionMaxScale)
        cancelAnimationFrame(selFitFrame)
        selFitFrame = requestAnimationFrame(() => animateTo(one))
        return
      }
      cancelAnimationFrame(selFitFrame)
      selFitFrame = requestAnimationFrame(() => animateTo(target))
    }),
    { defer: true },
  )

  createEffect(() => `${layout().width}x${layout().height}`, () => untrack(reclamp), { defer: true })

  // A pill counts as a card, because expanding it must not close the drawer.
  function isBackgroundClick(target: EventTarget | null): boolean {
    let el = target as Element | null
    while (el && el !== svg) {
      if (el.classList?.contains('node') || el.classList?.contains('collapse-pill')) return false
      el = el.parentElement
    }
    return true
  }

  function onBackgroundDblClick(e: MouseEvent) {
    if (isBackgroundClick(e.target)) resetView()
  }

  function resetView() {
    const l = layout()
    if (!svg || l.width === 0) return
    if (props.selectedId) {
      const capRow = capRowFor(props.selectedId)
      const capPodBox = capRow && capBulletFitBoxFor(capRow, props.selectedId)
      if (capPodBox) {
        fitCapBox(capPodBox)
        return
      }
      const capBox = capRowBoxFor(props.selectedId)
      if (capBox) {
        animateTo(fitNodeSet([capBox], 1.4))
        return
      }
      const r = related()
      const inSet = r ? l.nodes.filter((n) => r.nodes.has(n.id)) : []
      if (inSet.length > 0) {
        const sel = inSet.find((n) => n.id === props.selectedId)
        animateTo(fitNodeSetFloored(inSet, selectionMaxScale, sel ? { x: sel.x, y: sel.y } : undefined))
        return
      }
    }
    // Without a filter, use the layout box: the tracks of the Nodes view are wider than its nodes.
    const lit = matches() || props.healthFilter || activeKinds()
      ? l.nodes.filter((n) => !nodeFaded(n))
      : null
    if (!lit || lit.length === 0) {
      animateTo(fitNodeSetFloored([layoutBox(l)], 1.4, { x: 0, y: 0 }))
      return
    }
    animateTo(fitLit(lit))
  }

  // No MIN_FIT_SCALE, because the user asked to see every match.
  function frameMatches() {
    const l = layout()
    if (!svg || l.width === 0) return
    const lit = l.nodes.filter((n) => !nodeFaded(n))
    if (lit.length === 0) return
    animateTo(fitLit(lit))
  }

  // No MIN_FIT_SCALE, unlike a double-click: Fit shows everything, even if the text is too small.
  function fitAll() {
    const l = layout()
    if (!svg || l.width === 0) return
    const lit = matches() || props.healthFilter || activeKinds() ? l.nodes.filter((n) => !nodeFaded(n)) : null
    if (lit && lit.length > 0) {
      animateTo(fitLit(lit))
      return
    }
    animateTo(fitNodeSet([layoutBox(l)], 1.4))
  }

  return (
    // Below this zoom the card text is unreadable, so only the icons and colors stay.
    <div
      class={['topology', { 'labels-hidden': scale() < 0.45 }]}
      // The grid moves with the cards. The entries match the five background-image layers in the CSS,
      // and the last layer stays fixed.
      style={{
        'background-position': `${tx()}px ${ty()}px, ${tx()}px ${ty()}px, ${tx()}px ${ty()}px, ${tx()}px ${ty()}px, 0 0`,
        'background-size': `${GRID_MINOR * scale()}px ${GRID_MINOR * scale()}px, ${GRID_MINOR * scale()}px ${GRID_MINOR * scale()}px, ${GRID_MAJOR * scale()}px ${GRID_MAJOR * scale()}px, ${GRID_MAJOR * scale()}px ${GRID_MAJOR * scale()}px, 100% 100%`,
      }}
    >
      <Show when={shownHealth().length > 0}>
        {/* The drawer shrinks .topology, so stripe-over-drawer extends the stripe over the drawer. */}
        <div
          class={['topology-stripe', { 'stripe-over-drawer': !!props.selectedId }]}
          aria-hidden="true"
        >
          <For each={shownHealth()}>
            {(h) => (
              <span
                style={{ flex: healthStats()[h], 'background-color': healthColor(h) }}
                title={`${h}: ${healthStats()[h]}`}
              />
            )}
          </For>
        </div>
      </Show>
      <Show
        when={
          props.nodes.length > 0 &&
          (matches() || props.healthFilter || activeKinds()) &&
          filterMatchCount() === 0 &&
          // The count leaves out Nodes in the Nodes view, so a lit Node row must also rule it out.
          layout().nodes.every((n) => nodeFaded(n))
        }
      >
        <div class="topology-empty topology-filtered-out">
          <div class="topology-empty-text">No resources match the active filter.</div>
          <Show when={props.onClearFilters}>
            <button class="topology-clear" onClick={() => props.onClearFilters?.()}>
              clear all filters
            </button>
          </Show>
        </div>
      </Show>
      {/* Cards without edges look unconnected, so say that the filter hides the edges. */}
      <Show
        when={
          props.groupBy === 'relationship' &&
          props.nodes.length > 0 &&
          (props.relFilter?.size ?? 0) === 0 &&
          relChips().length > 0
        }
      >
        <div class="topology-rels-hidden" role="status">
          <span>Relationships hidden — all categories are off.</span>
          <Show when={props.onRelFilter}>
            <button class="topology-clear" onClick={() => props.onRelFilter?.('ownership')}>
              show ownership
            </button>
          </Show>
        </div>
      </Show>
      <Show
        when={
          isRelGrouping() &&
          !props.showOrphaned &&
          props.nodes.length > 0 &&
          visibleNodes().length === 0
        }
      >
        <div class="topology-empty topology-filtered-out">
          <div class="topology-empty-text">
            <Show
              when={
                props.nodes.length === 1 &&
                props.nodes[0].kind === 'ServiceAccount' &&
                props.nodes[0].name === 'default'
              }
              fallback={
                <>
                  {orphanIds().size} unconnected {orphanIds().size === 1 ? 'resource is' : 'resources are'} hidden — none are connected to anything in this view.
                </>
              }
            >
              This namespace is empty — only the <code>default</code> ServiceAccount that Kubernetes adds to every namespace.
            </Show>
          </div>
          <Show when={props.onShowOrphaned}>
            <button class="topology-clear" onClick={() => props.onShowOrphaned?.(true)}>
              show orphaned
            </button>
          </Show>
        </div>
      </Show>
      <Show when={props.nodes.length === 0}>
        <CanvasEmpty
          connected={props.connected}
          offline={props.offline}
          noAccess={props.noAccess}
          authFailed={props.authFailed}
          offlineReason={props.offlineReason}
          hint={emptyHint()}
        />
      </Show>
      <Toolbar
        toolbarRef={(el) => (toolbarEl = el)}
        searchRef={props.searchRef}
        query={query}
        setQuery={setQuery}
        matches={matches}
        matchOrdered={matchOrdered}
        matchPos={matchPos}
        frameMatches={frameMatches}
        activeKinds={activeKinds}
        capResource={capResource}
        setCapResource={setCapResource}
        relChips={relChips}
        shownHealth={shownHealth}
        healthStats={healthStats}
        isRelGrouping={isRelGrouping}
        orphanIds={orphanIds}
        kindChips={kindChips}
        kindsEdges={kindsEdges}
        kindsRowRef={(el) => (kindsRowEl = el)}
        updateKindsEdges={updateKindsEdges}
        selectedId={props.selectedId}
        onSelect={props.onSelect}
        healthFilter={props.healthFilter}
        onHealthFilter={props.onHealthFilter}
        onClearFilters={props.onClearFilters}
        groupBy={props.groupBy}
        onGroupBy={props.onGroupBy}
        relFilter={props.relFilter}
        onRelFilter={props.onRelFilter}
        showOrphaned={props.showOrphaned}
        onShowOrphaned={props.onShowOrphaned}
        onKindFilter={props.onKindFilter}
      />
      <svg
        ref={svg}
        class="topology-svg"
        onWheel={onWheel}
        onPointerDown={onPointerDown}
        onPointerMove={onPointerMove}
        onPointerUp={onPointerUp}
        onPointerCancel={onPointerUp}
        onDblClick={onBackgroundDblClick}
      >
        <defs>
          <marker id="arrow" viewBox="0 0 10 10" refX="9" refY="5" markerWidth="7" markerHeight="7" orient="auto-start-reverse">
            <path d="M 0 0 L 10 5 L 0 10 z" fill="var(--edge-color)" />
          </marker>
          <pattern id="cap-burst-hatch" width="6" height="6" patternUnits="userSpaceOnUse" patternTransform="rotate(45)">
            <line x1="0" y1="0" x2="0" y2="6" stroke="var(--text)" stroke-width="2" opacity="0.55" />
          </pattern>
        </defs>
        <g transform={`translate(${tx()},${ty()}) scale(${scale()})`}>
          <Show when={props.groupBy === 'nodes'}>
            <CapacityView
              rows={capRows()}
              scale={capInfo().scale}
              hasUsage={capInfo().hasUsage}
              resource={capResource()}
              selectedId={props.selectedId}
              segFaded={capSegFaded}
              aggFaded={capAggFaded}
              rowFaded={capRowFaded}
              onSelect={props.onSelect}
              onSelectBullet={(id, box) => { props.onSelect(id); fitCapBox(box) }}
              onToggleRow={toggleCapRow}
              onHover={(key, tip, e) => { setCapHover(key); showTip(tip, e) }}
              onLeave={() => { setCapHover(null); setCapTip(null) }}
            />
          </Show>
          <Show when={orphanSection()}>
            {(s) => (
              <g class="orphan-section-head" aria-hidden="true">
                <line class="orphan-section-rule" x1={s().x - 10} y1={s().y - 24} x2={s().x + Math.max(s().width + 10, 200)} y2={s().y - 24} />
                <text class="orphan-section-label" x={s().x - 10} y={s().y - 32}>Orphaned · no relationships</text>
              </g>
            )}
          </Show>
          <Show when={groups().length > 0}>
            <g class="kind-groups">
              <For each={groups()}>
                {(g) => (
                  <g
                    class={['kind-group', {
                      'kind-pod': g.kind === 'Pod',
                      faded: !!activeKinds() && !activeKinds()!.has(g.kind),
                      'kind-group-interactive': !!props.onKindFilter,
                    }]}
                    onClick={(e) => {
                      if ((e.target as Element).closest?.('.node')) return
                      props.onKindFilter?.(g.kind, true)
                    }}
                  >
                    <rect
                      class="kind-group-bg"
                      x={g.x - 10}
                      y={g.y - 6}
                      width={g.width + 20}
                      height={g.height + 16}
                      rx="8"
                    />
                    {/* Centers the icon on the capital letters of the 12px label. */}
                    <g class="kind-group-icon" transform={`translate(${g.x}, ${g.y + 3.7}) scale(0.86)`}>
                      {kindIcon(g.kind)}
                    </g>
                    <text class="kind-group-label" x={g.x + 16} y={g.y + 14}>
                      {g.kind} <tspan class="kind-group-count">{g.count}</tspan>
                    </text>
                  </g>
                )}
              </For>
            </g>
          </Show>
          <Show when={connFrames().length > 0}>
            <g class="conn-frames">
              <For each={connFrames()}>
                {(f) => (
                  <rect
                    class={['conn-frame', { expanded: f.expanded }]}
                    x={f.x}
                    y={f.y}
                    width={f.width}
                    height={f.height}
                    rx="11"
                  />
                )}
              </For>
            </g>
          </Show>
          <g class="edges">
            <For each={layout().edges}>
              {(e) => (
                <g
                  // The wide transparent path below is the hover target, because the visible line is too thin.
                  onPointerEnter={() => setHoverEnds({ from: e.from, to: e.to })}
                  onPointerLeave={() => setHoverEnds(null)}
                >
                  <title>{edgeTitle(e, nodeById())}</title>
                  <path class="edge-hit" d={edgePath(e.points)} fill="none" stroke="transparent" stroke-width="10" />
                  <path
                    class={{ faded: edgeFaded(e), adjacent: edgeAdjacent(e), owner: e.type === 'ownerReference' }}
                    d={edgePath(e.points)}
                    fill="none"
                    stroke="var(--edge-color)"
                    stroke-width={e.type === 'ownerReference' ? 1.8 : 1.2}
                    stroke-dasharray={isDashedEdge(e.type) ? '5 4' : undefined}
                    marker-end="url(#arrow)"
                  />
                  <Show when={NETWORK_EDGE_TYPES.has(e.type)}>
                    <path
                      class={{ flow: true, faded: edgeFaded(e), 'flow-lit': edgeFlowLit(e) }}
                      d={edgePath(e.points)}
                      fill="none"
                    />
                  </Show>
                </g>
              )}
            </For>
          </g>
          <g class="nodes">
            <For each={renderNodes}>
              {(n) => (
                <Show
                  when={n.collapse}
                  fallback={
                <g
                  class={['node', {
                    selected: n.id === props.selectedId,
                    faded: nodeFaded(n),
                    target: edgeEndpoint(n.id),
                    exiting: exitingIds().has(n.id),
                    [`h-${n.health.toLowerCase()}`]: true,
                    'kind-pod': n.kind === 'Pod',
                  }]}
                  /* CSS can animate this transform, unlike the SVG attribute, so cards glide to a new place. */
                  style={{ transform: `translate(${n.x - n.width / 2}px, ${n.y - n.height / 2}px)` }}
                  /* The deselect waits, so that a double-click can cancel it. */
                  onClick={() => {
                    if (n.id === props.selectedId && props.onDeselect) {
                      clearTimeout(cardClickTimer)
                      cardClickTimer = setTimeout(() => props.onDeselect?.(), 220)
                    } else {
                      props.onSelect(n.id)
                    }
                  }}
                  onDblClick={() => {
                    clearTimeout(cardClickTimer)
                    props.onSelect(n.id)
                  }}
                  onPointerEnter={() => setHoveredNodeId(n.id)}
                  onPointerLeave={() => setHoveredNodeId((cur) => (cur === n.id ? null : cur))}
                >
                  <title>{cardTitle(n, now())}</title>
                  <path class="node-bg" d={`M0 0 H${n.width - 10} L${n.width} 10 V${n.height} H0 Z`} />
                  <path class="node-notch" d={`M${n.width - 10} 0 L${n.width} 10`} />
                  <path class="node-bracket" d={`M0 12 L0 0 L12 0 M0 ${n.height - 12} L0 ${n.height} L12 ${n.height} M${n.width - 12} ${n.height} L${n.width} ${n.height} L${n.width} ${n.height - 12}`} />
                  {/* 2px above the center: with the kind label below it, a centered icon looks too low. */}
                  <g class="node-icon node-icon-large" transform="translate(10,12) scale(2)">
                    {kindIcon(n.kind)}
                  </g>
                  {/* Seven wide letters would cross the card edge, and shorter labels must not be stretched. */}
                  <text
                    class="node-kind"
                    x="24"
                    y="49"
                    text-anchor="middle"
                    textLength={cardKindLabel(n.kind).length > 6 ? 40 : undefined}
                    lengthAdjust="spacingAndGlyphs"
                  >
                    {cardKindLabel(n.kind)}
                  </text>
                  <text class="node-name" x="46" y="32">
                    {label(n)}
                  </text>
                  <Show when={n.status}>
                    <text class="node-status" x={n.width - 12} y="17" text-anchor="end" fill={healthTextColor(n.health)}>
                      {cardStatus(n.status!)}
                    </text>
                  </Show>
                  <Show when={rightBadge(n)}>
                    <text class="node-restarts" x={n.width - 12} y="50" text-anchor="end">
                      {rightBadge(n)}
                    </text>
                  </Show>
                </g>
                  }
                >
                  {(meta) => (
                    <CollapsePill
                      node={n}
                      meta={meta()}
                      query={query()}
                      healthFilter={props.healthFilter}
                      activeKinds={activeKinds()}
                      onToggle={() => toggleCluster(meta().key)}
                    />
                  )}
                </Show>
              )}
            </For>
          </g>
        </g>
      </svg>
      <Show when={visibleNodes().length > 0}>
        <div class="topology-count" aria-live="polite" aria-atomic="true">
          <Show
            when={matches() || props.healthFilter || activeKinds()}
            fallback={
              <>
                <Show
                  when={props.groupBy === 'nodes'}
                  fallback={<>{visibleNodes().length} resource{visibleNodes().length === 1 ? '' : 's'}</>}
                >
                  {shownPods().length} pod{shownPods().length === 1 ? '' : 's'}
                </Show>
                <Show when={props.groupBy === 'kind' && groups().length > 1}>
                  {' '}· {groups().length} kinds
                </Show>
                <Show when={props.groupBy === 'nodes' && capRows().length > 0}>
                  {' '}· {capRows().length} node{capRows().length === 1 ? '' : 's'}
                </Show>
              </>
            }
          >
            {/* With only a health or kind filter, this is the only count, so it is a button too. It is
                inside the live region, so that screen readers announce each change. */}
            <button
              type="button"
              class="topology-count-frame"
              disabled={filterMatchCount() === 0}
              onClick={frameMatches}
              title={
                filterMatchCount() === 0
                  ? 'Nothing matches the active filters.'
                  : `Click to frame the matching ${props.groupBy === 'nodes' ? 'pods' : 'resources'}.`
              }
            >
              {filterMatchCount()} of {props.groupBy === 'nodes' ? shownPods().length : visibleNodes().length}
              {/* "match", not "shown", because a fold can hide some of them. */}
              <span class="sr-only"> {props.groupBy === 'nodes' ? 'pods' : 'resources'} match</span>
            </button>
          </Show>
        </div>
      </Show>
      <Show when={props.nodes.length > 0}>
      <button class="topology-fit" onClick={fitAll} title="Fit all resources in view">
        <svg viewBox="0 0 12 12" width="11" height="11" aria-hidden="true">
          <path d="M 1 4 L 1 1 L 4 1 M 8 1 L 11 1 L 11 4 M 11 8 L 11 11 L 8 11 M 4 11 L 1 11 L 1 8" />
        </svg>
        Fit
      </button>
      </Show>
      <Show when={capTip()}>
        {(t) => {
          const d = () => t().d
          // Near an edge, the tooltip moves to the other side of the pointer. 374 is its CSS max-width of
          // 360 plus a margin.
          const pos = () => {
            const flipX = t().x > window.innerWidth - 374
            const flipY = t().y > window.innerHeight - 110
            return {
              left: `${flipX ? t().x - 14 : t().x + 14}px`,
              top: `${flipY ? t().y - 14 : t().y + 14}px`,
              transform: flipX || flipY ? `translate(${flipX ? '-100%' : '0'}, ${flipY ? '-100%' : '0'})` : undefined,
            }
          }
          return (
            <div class="cap-tooltip" style={pos()}>
              <div class="cap-tooltip-name">{d().title}</div>
              <Show when={d().sub}>{(sub) => <div class="cap-tooltip-sub">{sub()}</div>}</Show>
              <div class="cap-tooltip-value">{d().value}</div>
              <Show when={d().hint}>{(hint) => <div class="cap-tooltip-hint">{hint()}</div>}</Show>
            </div>
          )
        }}
      </Show>
    </div>
  )
}
