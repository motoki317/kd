import { createMemo, createSignal, For, Show, createEffect, on, onCleanup, onMount } from 'solid-js'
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

// Network edge types (routes/selects/governs) — the links over which traffic actually flows. The
// animated data-flow trace rides ONLY these, so the cybernetic motion visualizes real network data
// movement; ownership stays a static structure drawn with plain solid arrows. Sourced from the
// 'network' relationship category so it never drifts from relationships.ts.
const NETWORK_EDGE_TYPES = new Set(REL_CATEGORIES.find((c) => c.id === 'network')?.edges ?? [])

interface Props {
  nodes: KNode[]
  edges: KEdge[]
  selectedId: string | null
  healthFilter?: import('../types').Health | null
  // Multi-select set of kinds to spotlight. Empty / null means "show all"; a
  // non-empty set fades every node whose kind isn't in it. The parent owns the set so it
  // survives namespace/view transitions when desired (currently cleared on view change).
  kindFilter?: Set<string> | null
  // Toggle (or "solo" with Shift) a kind in the filter. `solo` clears the existing set and sets
  // the filter to exactly this kind — paired with the chip's onClick passing e.shiftKey.
  onKindFilter?: (k: string, solo?: boolean) => void
  // Spotlight a health state, or clear it (null). Drives the health-filter pills that now live in
  // this toolbar — moved out of the global topbar so every "filter the resources in front of me"
  // control sits in one block beside the search and kind chips.
  onHealthFilter?: (h: Health | null) => void
  connected: boolean
  // True when the SSE stream has errored (distinct from the pre-snapshot 'connecting' state). With an
  // empty graph this drives the empty-state message: a failed connection must NOT show the
  // "Connecting…" spinner (which implies active progress) — it shows a static "can't reach" message
  // pointing at the retry control, so the operator knows to act rather than wait.
  offline?: boolean
  // The namespace list loaded fine but is EMPTY: the cluster answered, this account just has no
  // read access. A terminal state of its own — neither "connecting" (nothing will arrive) nor
  // "offline" (nothing failed).
  noAccess?: boolean
  // kd's bootstrap (the contexts list) was answered 401/403: the auth proxy sent no identity, or
  // policy denies this user outright. Outranks every other empty state — nothing else can load.
  authFailed?: boolean
  // The active context's cache-build error, shown under the offline empty-state headline so the
  // failure diagnoses itself (expired credentials vs unreachable API) instead of a bare "retry".
  offlineReason?: string
  // groupBy selects the layout strategy: 'kind' → per-kind boxes, 'nodes' → host containers,
  // 'relationship' (default) → relationship depth-column tree. Replaces the old viewId. The
  // segmented control that sets it lives in this toolbar (onGroupBy); App owns the signal.
  groupBy?: import('../types').GroupBy
  onGroupBy?: (g: import('../types').GroupBy) => void
  // Capacity-view resource (cpu|memory). Owned by App so it round-trips through the URL like
  // groupBy/relFilter (shareable capacity-view links); this component only reads + requests changes.
  capResource?: CapResource
  onCapResource?: (r: CapResource) => void
  // relFilter is the set of relationship categories whose edges are drawn (and which therefore
  // drive connectivity). The toolbar's relationship chips toggle it via onRelFilter.
  relFilter?: ReadonlySet<RelCategory>
  onRelFilter?: (c: RelCategory, solo?: boolean) => void
  // In the relationship grouping, an "orphaned" resource — one no DISPLAYED edge touches — is hidden
  // by default so the canvas reads as the relationship tree, not a wall of loose cards. The toolbar's
  // "Show orphaned" checkbox flips this; App owns the signal so it round-trips through URL + localStorage.
  // Degraded orphans are the standing exception (see visibleNodes / healthStats): they always count in
  // the Degraded pill and surface when that filter is active, so triage reaches them even while hidden.
  showOrphaned?: boolean
  onShowOrphaned?: (v: boolean) => void
  // onClearFilters clears every active filter at once (search + health + kinds). Optional —
  // when omitted, the chip row's individual clears stay the only way to reset.
  onClearFilters?: () => void
  // scope identifies the current cluster+namespace, so the auto-fit re-frames only on a real
  // context/namespace switch — not when an SSE patch or a collapse expand/refold changes the node
  // set within the same scope (which must preserve the operator's current pan/zoom).
  scope?: string
  // capacity is the cluster-wide Node+Pod feed (with live usage) the Nodes group-by draws — every
  // namespace's pods on each node, so the view is the same in cluster and namespace scope and the
  // client just dims pods outside `namespace`. Null before the first `capacity` event.
  capacity?: Capacity | null
  // namespace is the selected namespace (or the cluster sentinel). The capacity view renders this
  // namespace's pods bright and dims the rest; the cluster sentinel treats every pod as own.
  namespace?: string
  search: string
  onSearch: (q: string) => void
  // Lets the app focus the topology search from the global "/" key — like Sidebar's
  // filterRef but for the resource search instead of the namespace filter.
  searchRef?: (el: HTMLInputElement) => void
  onSelect: (id: string) => void
  // Background click dismisses the open drawer. Optional — parent decides whether
  // the click-out behavior is wired (Topology tests pass no-op handlers).
  onDeselect?: () => void
}

// Edges other than ownership are drawn dashed so the parent-child backbone stays visually
// dominant (the primary relationship operators scan for first). EdgeRefers (CR-defined
// references) is rendered identically to the other non-ownership edges — same grey, same dash,
// same arrowhead — because "refers to" is semantically just another non-ownership relationship;
// only the hover tooltip names the specific kind. (Colour/shape distinction was dropped: it
// cluttered a dense canvas and the categories read the same to operators.)
// Blueprint-grid cell sizes (px at scale 1). The inline background-size below scales these by the live
// zoom so the grid pans and zooms WITH the cards.
const GRID_MINOR = 26
const GRID_MAJOR = 130

export default function Topology(props: Props) {
  // Per-cluster "+N more" collapse expansion state (see topology/collapseState.ts for the key scheme).
  const { expandedClusters, setExpandedClusters, toggleCluster } = createExpandedClusters()

  // Capacity view (Nodes group-by) control: which single resource sizes the bars. App owns the
  // signal (so it round-trips through the URL + localStorage like group-by/relationships, making the
  // capacity view shareable); here it's a read accessor + a change request. The bars are always the
  // explicit Req + Use stacked form (the overlay/Use-only mode was retired after live review).
  const capResource = (): CapResource => props.capResource ?? 'cpu'
  const setCapResource = (r: CapResource) => props.onCapResource?.(r)

  // Project the full streamed edge set onto the active relationship categories (reversing the
  // referenced-as-parent ones) — the client-side replacement for the old server per-view Filter.
  // Drives the LAYOUT and the selection-spotlight/fit (related()), so clicking a node only lights
  // and frames what's actually drawn. ownerName() still scans the full props.edges — name
  // shortening is a readability aid independent of which relationships are toggled on.
  const displayEdges = createMemo(() => projectEdges(props.edges, props.relFilter ?? EMPTY_RELS))

  // The relationship grouping is the default — an absent groupBy falls through to it (see the layout
  // memo's else branch), so "is this the relationship view" must treat undefined as yes, not just an
  // explicit 'relationship'. The orphan logic below keys off this so it engages on the default landing.
  const isRelGrouping = () => props.groupBy !== 'kind' && props.groupBy !== 'nodes'
  // Orphaned resources: nodes no DISPLAYED edge touches (relationship grouping only — the other views
  // group by kind/host, where "unconnected" is meaningless). Relative to the active relFilter, exactly
  // like the orphan blocks layoutGraph folds, so toggling a relationship reclassifies them in lockstep.
  const orphanIds = createMemo(() => {
    if (!isRelGrouping()) return EMPTY_IDS
    const touched = new Set<string>()
    for (const e of displayEdges()) (touched.add(e.from), touched.add(e.to))
    const s = new Set<string>()
    for (const n of props.nodes) if (!touched.has(n.id)) s.add(n.id)
    return s
  })
  // The nodes actually laid out: the full set minus hidden orphans. Orphans hide only in the
  // relationship grouping when "Show orphaned" is off — EXCEPT a Degraded orphan stays visible while the
  // Degraded health filter is active, so "show me what's broken" reaches unconnected trouble too (the
  // user's smoother-investigation ask). Drops only orphans, never folded nodes, so the collapse-pill
  // counts downstream stay honest.
  const visibleNodes = createMemo(() => {
    if (!isRelGrouping() || props.showOrphaned) return props.nodes
    const orph = orphanIds()
    if (orph.size === 0) return props.nodes
    const keepDegraded = props.healthFilter === 'Degraded'
    return props.nodes.filter((n) => !orph.has(n.id) || (keepDegraded && n.health === 'Degraded'))
  })

  // Relationship grouping (default): left-to-right depth columns following the displayed
  // relationship edges. A card is far wider than it is tall, so a parent's children read better
  // stacked in a vertical column to the right (LR). Orphans (no displayed edge) are split OUT of the
  // tree and laid out Kind-view style in a section BELOW it (layoutGraphWithOrphans), so the tree
  // reads as the relationship backbone and the loose resources read as a per-kind inventory. The
  // caller-side split keys off orphanIds; the health filter biases EVERY fold's representatives —
  // sibling-subtree pills, hub leaf grids, orphan kind-folds — like the Kind view.
  // The layout copies every field it is given, so it gets identities only: with whole nodes, each
  // status patch would run Dagre again. withLiveNodes adds the other fields back below.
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
    // Kind grouping: every resource in a per-kind box; the projected edges still draw on top
    // (suppressed until selection — see renderedEdges) so the cross-kind matrix stays readable.
    // While triaging by the health legend ("show me Degraded"), bias each fold's visible
    // representatives toward matching cards so the fold's face shows the trouble, not arbitrary
    // healthy siblings. Health-filter only (a discrete click); live search stays fade-only (no
    // per-keystroke relayout — see the fade comment below). The Kind and relationship branches
    // both read healthFilter (relayout on toggle is acceptable for a click); Nodes does not.
    if (props.groupBy === 'kind') {
      const hf = props.healthFilter
      return layoutGraphByKind(props.nodes, displayEdges(), expandedClusters(), hf ? (n) => n.health === hf : undefined)
    }
    // Nodes grouping: the capacity & usage visualization — node tracks (length ∝ allocatable) with
    // pods as usage-sized segments, reserved-vs-actual bars, expandable to per-pod bullets. Driven by
    // the live metrics-server usage feed (props.capacity.usage) + the active resource toggle.
    if (props.groupBy === 'nodes')
      return layoutGraphByCapacity(props.capacity?.nodes ?? [], props.capacity?.usage?.items, capResource(), props.namespace ?? '', expandedClusters())
    return withLiveNodes(relGeometry()!, liveNodes())
  })
  // Auto-expand the single fold hiding a navigated-to selection (Enter-cycle / ↑↓ / deep-link
  // targets are often folded behind a "+N more" pill) — see topology/collapseState.ts.
  autoExpandSelection({ selectedId: () => props.selectedId, layoutNodes: () => layout().nodes, setExpandedClusters })
  // Kind grouping draws a faint kind-label band above each kind box so the operator can scan
  // "this section is all Pods, that's all Services" without inferring it from card kinds.
  // Kind label bands. The Kind grouping bands every box; the relationship grouping bands ONLY its
  // orphan section (the trees below read by their backbone, not by kind), reusing the same per-kind box
  // visual so the loose resources look exactly like the Kind view (the user's ask). Nodes view: none.
  const groups = createMemo(() => {
    if (props.groupBy === 'kind') return kindGroups(layout())
    if (isRelGrouping()) return (layout() as OrphanLayout).orphanGroups ?? []
    return []
  })
  // The relationship grouping's orphan section gets a caption + rule marking the boundary, so the
  // kind-grouped boxes below read explicitly as "unconnected" rather than as more of the tree above.
  // Null in the Kind view (every box is a kind band there, so no single section to caption) and when
  // there are no orphans on screen. Bounds derive from the orphan kind bands.
  const orphanSection = createMemo(() => {
    if (props.groupBy === 'kind' || !isRelGrouping()) return null
    const g = groups()
    if (g.length === 0) return null
    const x = Math.min(...g.map((r) => r.x))
    const y = Math.min(...g.map((r) => r.y))
    const right = Math.max(...g.map((r) => r.x + r.width))
    return { x, y, width: right - x }
  })
  // Nodes grouping: the capacity layout's per-node row model (tracks, segments, bullets). Empty for
  // every other group-by. Cast is safe — layout() returns a CapacityLayout exactly when groupBy is
  // 'nodes' (the dispatch above), and CapacityLayout is a Layout superset.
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
  // In the Nodes (capacity) view, collapsed-row pods and nodes frame the whole node ROW they live
  // in — not related(), whose edges come from the namespace graph, not this cluster-wide feed.
  // Expanded-row pods use capBulletFitBoxFor instead. Returns the row box in center convention.
  const capRowBoxFor = (id: string | null) => {
    const row = capRowFor(id)
    if (!row) return null
    return { x: row.x + row.width / 2, y: row.y + row.height / 2, width: row.width, height: row.height }
  }
  // Expanding a node row reveals its per-pod bullets (much taller); collapsing folds them back (much
  // shorter). EITHER way, re-fit the viewport to that row's new box: on expand the operator sees the
  // pods they just opened, and on collapse they zoom back IN to the node instead of being stranded at
  // the zoomed-out scale the expanded row needed (the user's "zoom back to the collapsed node"). capRows()
  // is read AFTER toggling — the memo recomputes synchronously, so the box already reflects the new
  // (expanded or collapsed) geometry; the rAF lets the layout/DOM settle before fitting.
  const toggleCapRow = (host: string) => {
    toggleCluster(`host:${host}`)
    if (!svg) return
    const r = capRows().find((row) => row.host === host)
    if (!r) return
    // Expand and collapse re-fit differently. Collapse → a short row; fitCapBox centres it (zoom back IN
    // to the node). Expand → a row stacked tall with per-pod cards; centring its full height would crush
    // the width-proportional bars (see fitCapRowExpanded), so drive that fit from the width and top-anchor.
    if (expandedClusters().has(`host:${host}`)) fitCapRowExpanded(r)
    else fitCapBox({ x: r.x, y: r.y, width: r.width, height: r.height })
  }
  // Expanding a node reveals its per-pod cards, stacking the row to (potentially) thousands of px tall.
  // Fitting that whole height (the prior behaviour) crushed the WIDTH-proportional bars — the entire point
  // of this view — to noise (a 58-pod node drew 4px-tall cards). Instead drive the zoom from the row WIDTH
  // so the bars read at their true global scale; when the card stack is taller than the viewport, anchor it
  // to the TOP (cards are ordered largest-footprint-first — by max(reserved, used), so a big reserver
  // and a big live user both float up — so the heaviest pods sit up top and the operator pans down for
  // the long tail) rather than centring an unreadable whole.
  const fitCapRowExpanded = (r: { x: number; y: number; width: number; height: number }) => {
    if (!svg) return
    const center = { x: r.x + r.width / 2, y: r.y + r.height / 2, width: r.width, height: r.height }
    const target = fitNodeSetFloored([center], 1.2, { x: center.x, y: r.y })
    cancelAnimationFrame(selFitFrame)
    selFitFrame = requestAnimationFrame(() => animateTo(target))
  }
  // fitCapBox animates the viewport to frame a capacity-view box (a node row, or a single expanded pod
  // card). Takes a top-left box; selectionMaxScale lets a small pod card zoom in close while a tall
  // expanded node row stays moderate. Deferred a frame so a just-toggled layout has settled first.
  const fitCapBox = (b: { x: number; y: number; width: number; height: number }) => {
    if (!svg) return
    const center = { x: b.x + b.width / 2, y: b.y + b.height / 2, width: b.width, height: b.height }
    cancelAnimationFrame(selFitFrame)
    selFitFrame = requestAnimationFrame(() => animateTo(fitNodeSet([center], selectionMaxScale)))
  }
  // Relationship grouping has no kind/host container, so a fold's siblings + pill get a dedicated
  // grouping frame. Kind/Nodes already box by kind/host — a second frame there would double-border,
  // so connGroups is empty for those.
  const connFrames = createMemo(() =>
    props.groupBy !== 'kind' && props.groupBy !== 'nodes' ? connGroups(layout()) : [],
  )
  // Hint shown under the empty-state message, describing the current lens (grouping +
  // relationships) so an empty canvas still tells the operator what they're looking through.
  const emptyHint = () => {
    if (props.groupBy === 'nodes') return 'Pods grouped by the node they run on'
    if (props.groupBy === 'kind') return 'Every resource grouped by kind'
    const rels = [...(props.relFilter ?? EMPTY_RELS)]
    if (rels.length === 0) return 'No relationships selected — toggle one in the toolbar above'
    const labels = REL_CATEGORIES.filter((c) => rels.includes(c.id)).map((c) => c.label)
    return `Showing ${labels.join(', ')} relationships`
  }
  // Relationship toggle chips: one per category actually present in the graph (mirroring how the
  // kind chips derive from kinds present), each badged with how many of its edges exist.
  const relChips = createMemo(() => {
    const present = relCategoriesPresent(props.edges)
    return REL_CATEGORIES.filter((c) => present.has(c.id)).map((c) => {
      const types = new Set(c.edges)
      return { ...c, count: props.edges.filter((e) => types.has(e.type)).length }
    })
  })
  // Departing-node fade-out + the id-keyed reconciled card store (see topology/exitAnimation.ts).
  const { exitingIds, renderNodes } = createExitAnimation({ layoutNodes: () => layout().nodes, groupBy: () => props.groupBy })

  // Map each node to the longest PREFIX-PARENT name (prefixParentNames), so a child renders relative to
  // its parent in the tree. Walks the full edge set — see names.ts for the prefix/longest-match rules.
  const ownerName = createMemo(() => prefixParentNames(props.nodes, props.edges))

  // Age cards in place off the shared app clock (one 30s ticker for the whole UI — the drawer reads the
  // same one, so canvas and sidebar ages stay in lockstep). now() re-runs age memos when it ticks.
  const now = useNow
  const ageOf = (n: KNode) => (n.createdAt ? relativeAge(n.createdAt, now()) : '')
  // Right-side badge on the name line: combine restart count (when present) and age (when known).
  // Operators read either as a "needs a look" signal — a high restart count or a freshly-restarted
  // pod 30s old is just as interesting as a 90-day-old workload.
  const rightBadge = (n: KNode) => {
    const r = n.restarts ?? 0
    const age = ageOf(n)
    if (r > 0 && age) return `↻${r} · ${age}`
    if (r > 0) return `↻${r}`
    return age
  }
  // The parent-prefix dedup ("…-5tkrx") assumes the parent card is visibly adjacent — true only in
  // the relationship tree. In the Kind view pods from different apps share one box, so a deduped
  // name hides exactly the part that tells them apart; show the (middle-truncated) full name there.
  const label = (n: KNode) => cardName(n.name, props.groupBy === 'relationship' ? ownerName().get(n.id) : undefined)

  // Search query accessors: the query is owned by the parent so it resets on namespace/view change.
  const query = () => props.search
  const setQuery = (q: string) => props.onSearch(q)
  // The card currently under the pointer (relationship view). Feeds the spotlight as a hover PREVIEW —
  // hovering a card with the drawer closed fades to its direct neighbours, without selecting. Declared
  // before createSpotlight: its `related` memo runs eagerly on creation and reads hoverId() (TDZ).
  const [hoveredNodeId, setHoveredNodeId] = createSignal<string | null>(null)
  // Selection spotlight + search/kind-filter fade composition (see topology/spotlight.ts — the
  // fade precedence order lives there and is load-bearing).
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
  // The Nodes (capacity) view draws ONLY cluster Nodes + this namespace's Pods, sourced from the
  // cluster-wide capacity feed (props.capacity), NOT props.nodes' full per-kind inventory. Every count
  // that describes this view — the health pills (healthStats) and the bottom overlay — reads from this
  // displayed set, so none advertises a ConfigMap/Secret/CR the capacity canvas never draws (the
  // "182 resources" over a dozen pod bars bug). Pods alone are the grouped members the count headlines.
  const capacityShown = createMemo(() => {
    const ns = props.namespace ?? ''
    const clusterScope = ns === '' || ns === CLUSTER_SCOPE
    return (props.capacity?.nodes ?? []).filter(
      (n) => n.kind === 'Node' || (n.kind === 'Pod' && (clusterScope || n.namespace === ns)),
    )
  })
  const shownPods = createMemo(() => capacityShown().filter((n) => n.kind === 'Pod'))
  // True count of resources matching the active filter intersection (search ∩ health ∩ kind), over the
  // FULL node set. The bottom-left overlay must agree with the health pill / kind chip totals (which
  // both count props.nodes), but a folded collapse pill removes matching nodes from layout().nodes —
  // so counting only what's lit on canvas undercounts (a Degraded filter on a namespace whose troubled
  // Workflows are mostly folded read "15 of 341" while the pill said 57). Count over props.nodes so the
  // overlay reports the honest match total; the badged pills already point to the folded ones. In the
  // Nodes view the population is instead the displayed pods (capacityShown) — the only members drawn.
  const filterMatchCount = createMemo(() => {
    const q = query().trim()
    const hf = props.healthFilter
    const ak = activeKinds()
    const pool = props.groupBy === 'nodes' ? shownPods() : visibleNodes()
    return pool.filter(
      (n) => (!q || nodeMatches(n, q)) && (!hf || n.health === hf) && (!ak || ak.has(n.kind)),
    ).length
  })
  // Counts + worst-health per kind in the current view. Chips order by count (most-common first,
  // typically Pod) — predictable so the row doesn't reshuffle when a single resource flips state.
  // The per-kind worst health drives a small severity dot on the chip so the operator
  // spots WHICH kinds carry trouble without scanning the canvas; preserves the stable order while
  // still surfacing the answer to "where do I look first".
  // Per-kind count + worst-health, folding a collapsed pill's hidden nodes back so chips stay honest —
  // see computeKindStats for the fold-back rule.
  const kindStats = createMemo(() => computeKindStats(layout().nodes))
  const kindChips = createMemo(() =>
    [...kindStats().entries()]
      .sort((a, b) => b[1].count - a[1].count || a[0].localeCompare(b[0]))
      .map(([k, s]) => ({ kind: k, count: s.count, worst: s.worst })),
  )
  // Health distribution across the view's resources — the data behind the toolbar's health-filter
  // pills and the proportion stripe. Counts props.nodes directly: those are the raw graph nodes
  // (no synthetic collapse pills — pills are layout-only), and a collapsed cluster only hides LIVE
  // resources that are still in props.nodes, so the totals are the true per-health counts.
  // EXCEPT in the Nodes (capacity) view: that canvas draws only cluster Nodes + this namespace's
  // Pods — not props.nodes' full inventory (Deployments, Services, ConfigMaps, …). Tally health
  // over exactly the displayed set (every Node, plus own-namespace Pods from the cluster-wide
  // capacity feed) so the pills + stripe describe what's actually on screen.
  const healthStats = createMemo(() => {
    const c = {} as Record<Health, number>
    if (props.groupBy === 'nodes') {
      for (const n of capacityShown()) c[n.health] = (c[n.health] ?? 0) + 1
      return c
    }
    // When orphans are hidden, the pills count only what's on the canvas — EXCEPT Degraded, which always
    // counts every degraded resource (orphaned or not). So the Degraded pill advertises unconnected
    // trouble the operator can't otherwise see, and clicking it (visibleNodes' keepDegraded) reveals it.
    const hideOrph = isRelGrouping() && !props.showOrphaned
    for (const n of props.nodes) {
      if (hideOrph && n.health !== 'Degraded' && orphanIds().has(n.id)) continue
      c[n.health] = (c[n.health] ?? 0) + 1
    }
    return c
  })
  // Only surface states actually present (stable HEALTH_ORDER), so the row reads as a quiet "all
  // healthy" when nothing's wrong rather than a line of zeros.
  const shownHealth = createMemo(() => HEALTH_ORDER.filter((h) => healthStats()[h]))
  // Capacity-view hover spotlight + cursor-following tooltip (see topology/capacityHover.ts).
  const { capTip, setCapTip, showTip, setCapHover, capRowFaded, capSegFaded, capAggFaded } = createCapacityHover({
    capacityNodes: () => props.capacity?.nodes ?? [],
    nodeFaded,
    selectedId: () => props.selectedId,
    matches,
    healthFilter: () => props.healthFilter,
  })
  // Kind grouping draws NO arrows at all: the cross-kind backbone fans across the whole matrix with
  // no meaningful routing (cards sit in per-kind boxes, not along their links), so the lines are pure
  // noise — even on selection, where they tangled across boxes rather than tracing a path. With no
  // relationships drawn, the selection spotlight is also suppressed here (related() returns null for
  // 'kind' — see spotlight.ts): fading "related" cards scattered across the boxes signals nothing the
  // operator can follow. Every other view keeps its edges (their layouts route them meaningfully).
  const renderedEdges = createMemo(() => (props.groupBy === 'kind' ? [] : layout().edges))

  // Endpoints of the edge currently under the pointer: in a dense graph an edge's two
  // cards can be far apart or buried, so hovering the edge halos both ends to answer "what does this
  // connect?" without selecting. Null when no edge is hovered.
  const [hoverEnds, setHoverEnds] = createSignal<{ from: string; to: string } | null>(null)
  const edgeEndpoint = (id: string) => {
    const h = hoverEnds()
    return !!h && (h.from === id || h.to === id)
  }
  let svg: SVGSVGElement | undefined
  // The full-width control bar overlays the top of the canvas; the fit reads its live height so it
  // can centre the graph in the VISIBLE area below the bar instead of behind it.
  let toolbarEl: HTMLDivElement | undefined
  const {
    scale, tx, ty, animating, animateTo, snapTo, reclamp,
    fitNodeSet, fitNodeSetFloored, fitLit,
    onWheel, onPointerDown, onPointerMove, onPointerUp,
  } = createCamera({
    layout,
    svg: () => svg,
    toolbar: () => toolbarEl,
    // A click on the empty canvas dismisses the open drawer.
    onClick: (target) => {
      if (props.selectedId && isBackgroundClick(target)) props.onDeselect?.()
    },
  })
  const layoutBox = (l: { width: number; height: number }) => ({ x: l.width / 2, y: l.height / 2, width: l.width, height: l.height })
  // The Kinds filter is a strict single line that scrolls horizontally when a namespace has more kinds
  // than fit. Without an edge cue the truncation reads as "that's all there is" (macOS hides the
  // scrollbar until use), so an operator misses off-screen kinds. Track which edges still have content
  // and fade them (scrollEdges + the .scroll-l/.scroll-r mask classes).
  let kindsRowEl: HTMLDivElement | undefined
  const [kindsEdges, setKindsEdges] = createSignal<ScrollEdges>({ l: false, r: false })
  const updateKindsEdges = () => {
    const el = kindsRowEl
    if (el) setKindsEdges(scrollEdges(el.scrollLeft, el.scrollWidth, el.clientWidth))
  }
  // Recompute when the chip set changes (a namespace/view switch changes how many kinds overflow). The
  // <For> commits a tick after kindChips(), so defer the DOM measure to the microtask queue.
  createEffect(() => {
    kindChips() // track
    queueMicrotask(updateKindsEdges)
  })
  let selFitFrame = 0 // rAF handle for the deferred selection-fit
  // A selection-fit waiting for the canvas to reach its post-drawer width. Opening the drawer mounts
  // a flex sibling that shrinks the SVG, but the mount+reflow lands an unpredictable frame or two
  // after the selectedId change (the drawer is even absent from the DOM on the first rAF) — so a
  // fixed rAF count measured the FULL pre-drawer width and framed the selection half-under the drawer
  // (the reported "zoom centres on the canvas incl. the hidden part"). Instead the selection-fit is
  // run from the SVG ResizeObserver, which fires exactly when that shrink lands (width then settled),
  // or immediately when the drawer is already open (re-selection, no resize to wait for).
  let pendingSelFit: { inSet: { x: number; y: number; width: number; height: number }[]; focus?: { x: number; y: number } } | null = null
  const runSelFit = () => {
    if (!pendingSelFit || !svg) return
    // Only fit once the canvas is actually in its drawer-open (shrunk) state. The drawer mounts a
    // frame or two after selection, and a re-selection can briefly bounce the canvas back to full
    // width — fitting against that full width would frame the selection half-under the drawer. So
    // bail while the SVG still spans its whole .main column and let the ResizeObserver re-invoke this
    // when the drawer's shrink lands. (mainW unknown → no occlusion to wait for → fit immediately.)
    const mainW = svg.closest('.main')?.clientWidth
    if (mainW != null && svg.getBoundingClientRect().width >= mainW - 1) return
    const { inSet, focus } = pendingSelFit
    pendingSelFit = null
    animateTo(fitNodeSetFloored(inSet, selectionMaxScale, focus))
  }
  let cardClickTimer: ReturnType<typeof setTimeout> | undefined // deferred deselect, cancelled by dblclick
  onCleanup(() => {
    cancelAnimationFrame(selFitFrame)
    clearTimeout(cardClickTimer)
  })

  // Fit-all on a real scope switch (context/namespace) OR a client-side restructure (grouping /
  // relationship-filter change) — but NOT on node-count churn (a collapse expand or an SSE
  // add/remove must preserve the operator's pan/zoom). `pendingFit` defers the fit until the
  // layout actually has geometry (the first SSE frame can arrive after a flip, while width is
  // still 0). First mount is a snap (no animation); later switches glide.
  let fitScope = 'init'
  let layoutKey = 'init'
  let pendingFit = true
  let firstFit = true
  // freshData closes a race that exists ONLY for real scope switches: App closes the old SSE and
  // setGraph(emptyState()) on a ctx/ns change, so the new namespace's nodes stream in async — for
  // one beat layout() is computed from the OLD nodes (a giant transient box). width === 0 is the
  // reliable "the new scope's data is incoming" marker; we refuse to fit until we've seen that
  // reset, skipping the stale pre-reset layout. A grouping/relationship change is DIFFERENT — it
  // re-projects the SAME, already-present graph (no resubscribe, no empty frame), so it must fit
  // immediately and must NOT arm the freshData wait, or the fit would never fire.
  let freshData = true
  const relKey = () => [...(props.relFilter ?? EMPTY_RELS)].sort().join(',')
  createEffect(() => {
    const l = layout()
    const scope = props.scope ?? ''
    const lk = `${props.groupBy ?? ''}|${relKey()}|${props.showOrphaned ? 'o' : ''}`
    if (scope !== fitScope) {
      fitScope = scope
      layoutKey = lk
      pendingFit = true
      freshData = false // real scope switch: wait for the graph reset before trusting geometry
    } else if (lk !== layoutKey) {
      layoutKey = lk
      pendingFit = true
      freshData = true // client-only restructure: data already present, fit the next frame
    }
    if (!svg) return
    if (l.width === 0) {
      freshData = true // the graph was cleared for the incoming scope; the next non-empty is real
      return
    }
    if (!pendingFit || !freshData) return
    if (props.selectedId) {
      pendingFit = false // selection-fit owns this scope's first frame; don't also fit-all
      return
    }
    pendingFit = false
    // Frame the whole graph driven by the canvas WIDTH (fitBoxFloored): a tall tree fills the width and
    // overflows vertically (top-anchored, scroll down) instead of shrinking to fit the height into an
    // unreadable speck. Still never below MIN_FIT_SCALE, never above 1.4. (The 60px padding is the only
    // edge margin — no extra breathing factor here, so the width is used to maximise text size.)
    const target = fitNodeSetFloored([layoutBox(l)], 1.4, { x: 0, y: 0 })
    if (firstFit) {
      firstFit = false
      snapTo(target)
    } else {
      animateTo(target)
    }
  })

  // Track SVG size so resizes keep the graph on-screen. Drawer open/close and window
  // resizes both squeeze/grow the SVG; without this the existing pan stays at old coords and the
  // graph can drift off-screen. Closing the drawer is the dominant trigger, and the operator's zoom
  // must survive it (see the deselect branch above) — so preserve the current scale and only
  // re-clamp the translate into the resized viewport, rather than re-fitting to fit-all and throwing
  // the zoom away. The Fit button / double-click still fit on demand. A pending selection fit owns the drawer
  // opening; an already-selected resource still needs this clamp. Debounce via rAF so a continuous
  // resize (window drag) doesn't fight the animation.
  // Guarded for jsdom (no ResizeObserver).
  onMount(() => {
    if (!svg || typeof ResizeObserver === 'undefined') return
    let rafId = 0
    const ro = new ResizeObserver(() => {
      if (rafId) cancelAnimationFrame(rafId)
      rafId = requestAnimationFrame(() => {
        rafId = 0
        updateKindsEdges() // bar width changed → re-evaluate which kind chips overflow
        if (!svg) return
        // The drawer just opened and shrank the canvas: the width is now settled, so run the
        // selection-fit that was waiting for it (frames the selection against the visible canvas,
        // not the pre-drawer width). This fit must precede the generic clamp below.
        if (pendingSelFit) {
          runSelFit()
          return
        }
        // Camera animations clamp every frame against the live SVG and toolbar geometry, so they
        // already enforce the resized bound. Cancelling one for a later observer batch can strand
        // a first-selection fit near its starting camera with the selected card still off-screen.
        // Otherwise snap, not animate: a resize is a viewport change, not a user-initiated transition.
        if (!animating()) reclamp()
      })
    })
    ro.observe(svg)
    if (toolbarEl) ro.observe(toolbarEl)
    onCleanup(() => {
      if (rafId) cancelAnimationFrame(rafId)
      ro.disconnect()
    })
  })

  // When the selection changes, smoothly frame the selected resource's full subtree (computed by
  // related()) — answers the user's "zoom to selected + related" without requiring a manual Fit.
  // Selection cleared → keep the current pan/zoom untouched. Clicking the canvas to close the drawer
  // is the operator's way of saying "show me the next resource", so re-fitting to fit-all here just
  // throws the viewport away and forces them to re-zoom (the Fit button / double-click still fit on demand).
  createEffect(
    on(
      () => props.selectedId,
      (id) => {
        if (!svg) return
        const l = layout()
        if (l.width === 0) return
        if (!id) {
          pendingSelFit = null // deselect: drop any fit waiting on the drawer so it can't fire late
          return
        }
        // Nodes view: an expanded pod frames its bullet's readable bar region regardless of whether
        // selection came from a click, keyboard, search, or deep link. Nodes and collapsed-row pods
        // retain the row fit. Entering here means the id is on a row; otherwise use the relationship path.
        const capRow = capRowFor(id)
        if (capRow) {
          const podBox = capBulletFitBoxFor(capRow, id)
          if (podBox) {
            fitCapBox(podBox)
          } else if (expandedClusters().has(`host:${capRow.host}`)) {
            // Selecting the node NAME (opening its drawer) frames the row exactly like CLICKING the row
            // does (toggleCapRow): width-driven + top-anchored when expanded, centred when collapsed.
            fitCapRowExpanded(capRow)
          } else {
            fitCapBox({ x: capRow.x, y: capRow.y, width: capRow.width, height: capRow.height })
          }
          return
        }
        const r = related()
        if (!r) return
        const inSet = l.nodes.filter((n) => r.nodes.has(n.id))
        if (inSet.length === 0) return
        // Frame the selected subtree, but never below the legible floor: a resource whose related
        // subtree spans the whole namespace would otherwise zoom out to a speck (the operator's "click
        // a large resource and it gets too small"). When floored, centre on the SELECTED card itself so
        // it stays viewable, with as much of the surrounding subtree in view as the floor allows.
        const sel = inSet.find((n) => n.id === id)
        const focus = sel ? { x: sel.x, y: sel.y } : undefined
        // The drawer changes the canvas width. A first selection fits after resize; a re-selection can fit now.
        pendingSelFit = { inSet, focus }
        cancelAnimationFrame(selFitFrame)
        selFitFrame = requestAnimationFrame(runSelFit)
      },
      { defer: true },
    ),
  )

  // Fit on a deliberate filter change, not on keystrokes or stream updates that interrupt navigation.
  const filterKey = () =>
    `${props.healthFilter ?? ''}|${[...(props.kindFilter ?? [])].sort().join(',')}`
  createEffect(
    on(filterKey, () => {
      if (!svg || props.selectedId) return
      if (!props.healthFilter && !activeKinds()) return // cleared → keep the current view
      const l = layout()
      if (l.width === 0) return
      const lit = l.nodes.filter((n) => !nodeFaded(n))
      if (lit.length === 0) return // filter matched nothing laid out — don't fly to an empty box
      const target = fitLit(lit)
      if (target.scale < MIN_FIT_SCALE) {
        // Scattered matches cannot all fit legibly; land on the worst one instead.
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
    }, { defer: true }),
  )

  createEffect(
    on(
      () => `${layout().width}x${layout().height}`,
      reclamp,
      { defer: true },
    ),
  )

  // isBackgroundClick reports whether a click landed on the empty canvas — no interactive ancestor
  // up to the svg. A card (.node) or a collapse "show more" pill (.collapse-pill) has its own
  // onClick, so it counts as a hit, not background. Without the pill check, clicking "show more"
  // while a resource is selected deselected it, closing the drawer out from under the operator who
  // only meant to expand the cluster.
  function isBackgroundClick(target: EventTarget | null): boolean {
    let el = target as Element | null
    while (el && el !== svg) {
      if (el.classList?.contains('node') || el.classList?.contains('collapse-pill')) return false
      el = el.parentElement
    }
    return true
  }

  // Double-clicking empty canvas re-fits the view, a common gesture in graph editors.
  function onBackgroundDblClick(e: MouseEvent) {
    if (isBackgroundClick(e.target)) resetView()
  }

  function resetView() {
    const l = layout()
    if (!svg || l.width === 0) return
    // When a selection is active, re-frame the selection's connected subtree
    // (same set the click-into-selection effect targets). Otherwise fall back to the
    // filter-aware fit-all. Without this, the operator who manually panned
    // away from their selected subtree would lose it on double-click — they'd have to click the
    // selection again to recover the frame.
    if (props.selectedId) {
      const capRow = capRowFor(props.selectedId)
      const capPodBox = capRow && capBulletFitBoxFor(capRow, props.selectedId)
      if (capPodBox) {
        fitCapBox(capPodBox)
        return
      }
      // Nodes view: a node or a pod in a collapsed row re-frames its node row.
      const capBox = capRowBoxFor(props.selectedId)
      if (capBox) {
        animateTo(fitNodeSet([capBox], 1.4))
        return
      }
      const r = related()
      const inSet = r ? l.nodes.filter((n) => r.nodes.has(n.id)) : []
      if (inSet.length > 0) {
        // Floor + centre-on-selection, mirroring the click-into-selection effect: re-framing a
        // wide subtree must not zoom past legibility either.
        const sel = inSet.find((n) => n.id === props.selectedId)
        animateTo(fitNodeSetFloored(inSet, selectionMaxScale, sel ? { x: sel.x, y: sel.y } : undefined))
        return
      }
    }
    // When any filter is active, frame just the lit subset — otherwise "Fit" gives you a
    // viewport of mostly-faded cards with the actual interesting nodes shrunk down. With no
    // filter the full layout BOX is the right frame — NOT the node boxes: in the
    // capacity view layout().nodes are small hit-targets (pod segments, node labels) while the
    // drawn content is the full-width tracks/bars, so framing the boxes zoomed Fit to 1.4x and
    // left the track running 4 viewports wide on a phone. The box also covers kind-band headers.
    const lit = matches() || props.healthFilter || activeKinds()
      ? l.nodes.filter((n) => !nodeFaded(n))
      : null
    if (!lit || lit.length === 0) {
      // No filter (or a filter that excluded everything): frame the whole drawn layout, width-driven so
      // a tall tree renders large and overflows vertically (top-anchored) rather than shrinking to a
      // speck — Fit / double-click maximise readable text against the canvas width (the operator's report).
      animateTo(fitNodeSetFloored([layoutBox(l)], 1.4, { x: 0, y: 0 }))
      return
    }
    animateTo(fitLit(lit))
  }

  // Frame the current match set on demand — the click affordance on the "N matches" pill. Search
  // deliberately does NOT auto-fit while typing (per-keystroke jumps; see the filter auto-fit effect),
  // so after typing, the matches sit lit but off-screen behind faded cards with no obvious way to
  // reach them but Enter (keyboard) or Fit (whose match-scoping isn't discoverable from the count).
  // This makes the count itself the affordance: click it to fly to the matches. Unlike resetView
  // it ignores any active selection and always frames the lit subset, so the count answers "where are
  // my matches?" predictably. No scale floor — an explicit gesture, like the manual Fit, may zoom to a
  // speck when matches are scattered; only the AUTOMATIC filter-fit keeps the floor.
  function frameMatches() {
    const l = layout()
    if (!svg || l.width === 0) return
    const lit = l.nodes.filter((n) => !nodeFaded(n))
    if (lit.length === 0) return
    animateTo(fitLit(lit))
  }

  // fitAll: the bottom-right Fit button. Frames everything with NO legibility floor, so a dense graph
  // zooms all the way out until every resource is on screen — the operator's "show me everything".
  // Distinct from resetView (double-click), which floors at MIN_FIT_SCALE to keep text readable and
  // re-frames the selected subtree. When a filter is active it frames just the lit subset (mirroring
  // resetView's filter-aware rule): fitting the whole faded graph would shrink the matches to specks — but
  // still WITHOUT the floor, unlike the automatic filter-fit. On a sparse, unfiltered view the floor
  // never binds, so this and double-click coincide; the difference shows only when the fit is sub-floor.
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
    // Below ~0.45 zoom the fixed-size card text renders at a few unreadable pixels, so it's just
    // noise over the overview. labels-hidden fades the text out, leaving a clean map of health-tinted,
    // icon-only cards; hover/click still reveal the detail. The icon + card color carry kind + health
    // at any zoom.
    <div
      class="topology"
      classList={{ 'labels-hidden': scale() < 0.45 }}
      // Track the canvas transform with the blueprint grid so it pans/zooms WITH the cards instead of
      // sitting still under them: position = the content origin in screen space (tx,ty); cell size =
      // base × scale. The five entries match the five background-image layers (minor ×2, major ×2,
      // radial sheen) in CSS order — the sheen stays fixed (0 / 100%). Minor lines fade under
      // .labels-hidden (topology.css) so a zoomed-out canvas doesn't haze into a solid field.
      style={{
        'background-position': `${tx()}px ${ty()}px, ${tx()}px ${ty()}px, ${tx()}px ${ty()}px, ${tx()}px ${ty()}px, 0 0`,
        'background-size': `${GRID_MINOR * scale()}px ${GRID_MINOR * scale()}px, ${GRID_MINOR * scale()}px ${GRID_MINOR * scale()}px, ${GRID_MAJOR * scale()}px ${GRID_MAJOR * scale()}px, ${GRID_MAJOR * scale()}px ${GRID_MAJOR * scale()}px, 100% 100%`,
      }}
    >
      {/* Health-distribution stripe: a thin bar pinned to the top edge of the canvas, one segment
          per present state sized in proportion — the "what's this namespace doing?" read at a
          glance (a sliver of red on a sea of green). Spans the FULL width of the main view (a
          fixed status bar, like the old topbar stripe), deliberately decoupled from the filter
          pills so its width never varies with how many pills are showing. */}
      <Show when={shownHealth().length > 0}>
        {/* The stripe lives inside .topology, which is the flex child that shrinks to make room
            for the detail drawer. Left alone it would narrow with the canvas; stripe-over-drawer
            extends it back across the drawer so the status bar always spans the full main view.
            The overflow:hidden on .main clips the (over-extended) tail to the main edge. */}
        <div
          class="topology-stripe"
          classList={{ 'stripe-over-drawer': !!props.selectedId }}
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
      {/* Filtered-everything-out overlay: when a filter is active and nothing
          is lit, surface that clearly + a one-click clear button so the operator doesn't have
          to guess why the canvas looks dim. Sits above the canvas like the empty state. */}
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
      {/* Relationships-hidden hint (explicit-over-implicit): in the relationship grouping an empty
          relFilter draws every card with NO edges — visually indistinguishable from "these resources
          have no connections". Surface that the edges are hidden BY CHOICE, with a one-click restore
          of the default (ownership). Gated on relationships actually existing (relChips) so a
          genuinely edge-less namespace doesn't get a misleading "toggle one" prompt. A non-blocking
          bottom toast — the cards stay the focus and remain interactive (unlike .topology-empty). */}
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
      {/* Everything-orphaned overlay: hiding orphans emptied the canvas (every resource is unconnected),
          which would otherwise read as a mysterious blank. Say so and offer the one-click reveal. */}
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
            {/* A freshly-created namespace holds exactly the default ServiceAccount Kubernetes adds
                automatically — for a beginner, "1 unconnected resource is hidden" reads as a riddle
                where "this namespace is empty" is the honest answer. */}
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
      {/* The canvas control bar (search / Group / Relationships / Health / Kinds) — see
          topology/Toolbar.tsx. Topology keeps the toolbar element ref (the viewport fit reads its
          live height) and the kinds-row scroll-edge state (the svg ResizeObserver re-measures it). */}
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
          {/* Diagonal hatch marking a pod bursting past its request, overlaid on the health-colored
              segment so "over request" reads unambiguously — distinct from the amber suspended hue. */}
          <pattern id="cap-burst-hatch" width="6" height="6" patternUnits="userSpaceOnUse" patternTransform="rotate(45)">
            <line x1="0" y1="0" x2="0" y2="6" stroke="var(--text)" stroke-width="2" opacity="0.55" />
          </pattern>
        </defs>
        <g transform={`translate(${tx()},${ty()}) scale(${scale()})`}>
          {/* Nodes view: the capacity & usage visualization. Each node is a horizontal track
              (length ∝ allocatable) with pods drawn as usage-sized segments; reserved-vs-actual
              shows as two stacked bars per node — a usage bar above a requested bar.
              Expanding a node unfolds per-pod bullets with request/limit ticks + overshoot. */}
          <Show when={props.groupBy === 'nodes'}>
            {/* The bar/segment/bullet SVG lives in CapacityView; this host keeps every signal
                (layout, fade/spotlight, hover tooltip, viewport fitting) and hands down plain
                props/callbacks, so the canvas state model stays in one place. */}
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
          {/* Relationship view's orphan section header: a caption + rule above the kind-grouped
              unconnected resources, separating them from the relationship trees above (explicit over
              implicit — the gap alone could read as just more tree). */}
          <Show when={orphanSection()}>
            {(s) => (
              <g class="orphan-section-head" aria-hidden="true">
                <line class="orphan-section-rule" x1={s().x - 10} y1={s().y - 24} x2={s().x + Math.max(s().width + 10, 200)} y2={s().y - 24} />
                <text class="orphan-section-label" x={s().x - 10} y={s().y - 32}>Orphaned · no relationships</text>
              </g>
            )}
          </Show>
          {/* All view: a faint kind label sits above each kind group, so the eye can sweep
              "Pods here, Services there" without inferring it from card text. Underlay only —
              no interactivity; cards above remain selectable normally. */}
          <Show when={groups().length > 0}>
            <g class="kind-groups">
              <For each={groups()}>
                {(g) => (
                  <g
                    class="kind-group"
                    classList={{
                      'kind-pod': g.kind === 'Pod',
                      // Fade the whole kind group (label + bg + cards) when a kind filter is
                      // active and this kind isn't in it — otherwise the bg rect + label stay
                      // opaque while cards inside fade, which reads as a stale leftover.
                      faded: !!activeKinds() && !activeKinds()!.has(g.kind),
                      'kind-group-interactive': !!props.onKindFilter,
                    }}
                    // Clicking a kind group's bg/label solos that kind in the filter,
                    // matching Shift+click on the kind chip. Faster than scanning the chip row when
                    // the operator is already looking at the "All view" cluster they want to focus on.
                    onClick={(e) => {
                      if ((e.target as Element).closest?.('.node')) return // a card click takes priority
                      props.onKindFilter?.(g.kind, true)
                    }}
                  >
                    {/* Subtle background rect behind the whole kind group (label + cards) gives the
                        grouping a tactile container so kind boundaries read spatially, not just via
                        spacing. Drawn before the icon and label so it's the underlay. */}
                    <rect
                      class="kind-group-bg"
                      x={g.x - 10}
                      y={g.y - 6}
                      width={g.width + 20}
                      height={g.height + 16}
                      rx="8"
                    />
                    {/* A 12px kind icon centered on the label's optical center: the 12px uppercase
                        label's baseline sits at y+14, so its cap-height midpoint is ~y+9.7; the
                        scaled icon's content center is 0.86*7 ≈ 6 below its translate origin. */}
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
          {/* Connectivity views: a grouping frame around each collapse cluster (visible siblings +
              pill), so a fold reads as one unit the pill folds/unfolds. Drawn under the cards as a
              dashed underlay; expanded frames get a solid-ish accent so "this block is unfolded"
              is obvious at a glance. Empty for All/Nodes (their kind/host boxes already group). */}
          <Show when={connFrames().length > 0}>
            <g class="conn-frames">
              <For each={connFrames()}>
                {(f) => (
                  <rect
                    class="conn-frame"
                    classList={{ expanded: f.expanded }}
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
            <For each={renderedEdges()}>
              {(e) => (
                <g
                  // Hovering anywhere on the edge halos both endpoint cards. The hit
                  // target is the wide transparent companion path below, since the visible 1-2px line
                  // is nearly impossible to hover in a dense graph.
                  onPointerEnter={() => setHoverEnds({ from: e.from, to: e.to })}
                  onPointerLeave={() => setHoverEnds(null)}
                >
                  {/* <title> on the path makes hover reveal the relationship type. */}
                  <title>{edgeTitle(e, nodeById())}</title>
                  <path class="edge-hit" d={edgePath(e.points)} fill="none" stroke="transparent" stroke-width="10" />
                  <path
                    classList={{ faded: edgeFaded(e), adjacent: edgeAdjacent(e), owner: e.type === 'ownerReference' }}
                    d={edgePath(e.points)}
                    fill="none"
                    stroke="var(--edge-color)"
                    stroke-width={e.type === 'ownerReference' ? 1.8 : 1.2}
                    stroke-dasharray={isDashedEdge(e.type) ? '5 4' : undefined}
                    marker-end="url(#arrow)"
                  />
                  {/* Blueprint data-flow trace: a cyan dash that travels NETWORK edges (Ingress→
                      Service→Pod traffic, NetworkPolicy) so the motion visualizes actual data flowing
                      over the link. Ownership keeps plain solid arrows (structure, not traffic) — that
                      kept the dense backbone from shimmering. Brighter/faster on edges adjacent to the
                      selection; stilled under reduced-motion. */}
                  <Show when={NETWORK_EDGE_TYPES.has(e.type)}>
                    <path
                      classList={{ flow: true, faded: edgeFaded(e), 'flow-lit': edgeFlowLit(e) }}
                      d={edgePath(e.points)}
                      fill="none"
                    />
                  </Show>
                </g>
              )}
            </For>
          </g>
          <g class="nodes">
            {/* Render layout().nodes + exiting() so removed cards keep their last-known position
                while fading out — operators see "what left" rather than a card vanishing. The Nodes
                group-by draws its own bar visualization above (cap-view), so the card renderer is
                skipped there — its layout().nodes are segment hit-boxes, not cards. */}
            <For each={renderNodes}>
              {(n) => (
                <Show
                  when={n.collapse}
                  fallback={
                <g
                  class="node"
                  classList={{
                    selected: n.id === props.selectedId,
                    faded: nodeFaded(n),
                    // Endpoint of the hovered edge: a transient accent halo.
                    target: edgeEndpoint(n.id),
                    exiting: exitingIds().has(n.id),
                    [`h-${n.health.toLowerCase()}`]: true,
                    // Pod kind gets a CSS hook for the accent treatment: pods are the
                    // fundamental workload, so they read distinct from their controllers/services
                    // even before the operator focuses on the card.
                    'kind-pod': n.kind === 'Pod',
                  }}
                  /* CSS transform (not the SVG attribute) so browsers can transition position
                     changes — when SSE patches shift the Dagre layout, cards glide to their new
                     spots instead of teleporting. See .node { transition: transform … } in CSS. */
                  style={{ transform: `translate(${n.x - n.width / 2}px, ${n.y - n.height / 2}px)` }}
                  /* Clicking the already-selected card deselects (mirrors how the legend pills and
                     kind chips toggle on a repeat click). The toggle-OFF is
                     deferred a beat so a double-click can cancel it — otherwise double-clicking a
                     card (a natural "focus this" gesture) ran select(click1)→deselect(click2) and
                     left nothing selected. Selecting stays immediate; only deselect waits. */
                  onClick={() => {
                    if (n.id === props.selectedId && props.onDeselect) {
                      clearTimeout(cardClickTimer)
                      cardClickTimer = setTimeout(() => props.onDeselect?.(), 220)
                    } else {
                      props.onSelect(n.id)
                    }
                  }}
                  onDblClick={() => {
                    // Cancel the pending deselect from this double-click's second click, and make
                    // sure the card ends up selected + framed (selection-fit runs on select).
                    clearTimeout(cardClickTimer)
                    props.onSelect(n.id)
                  }}
                  /* Hover preview spotlight (relationship view, drawer closed): point at a card and
                     its direct relationships light while the rest fades — a no-commit preview of the
                     selection focus. The spotlight ignores hover while a selection owns the view, so
                     setting the id unconditionally is safe (subjectId gates it). No camera move. */
                  onPointerEnter={() => setHoveredNodeId(n.id)}
                  onPointerLeave={() => setHoveredNodeId((cur) => (cur === n.id ? null : cur))}
                >
                  {/* Hover tooltip: a compact "everything on the card + a little more" view, so
                      a tightly-truncated card in a zoomed-out graph still reveals the full name,
                      age, host (pods), and restart count without selecting it. */}
                  <title>{cardTitle(n, now())}</title>
                  {/* Blueprint card (theme overhaul): a notched "tech panel" — sharp corners with
                      the top-right chamfered, the cut traced in accent (.node-notch), and corner
                      brackets (.node-bracket) that light up on selection. Health stays carried by
                      the body border + tint (see CSS), so the schematic framing never bears status. */}
                  <path class="node-bg" d={`M0 0 H${n.width - 10} L${n.width} 10 V${n.height} H0 Z`} />
                  <path class="node-notch" d={`M${n.width - 10} 0 L${n.width} 10`} />
                  <path class="node-bracket" d={`M0 12 L0 0 L12 0 M0 ${n.height - 12} L0 ${n.height} L12 ${n.height} M${n.width - 12} ${n.height} L${n.width} ${n.height} L${n.width} ${n.height - 12}`} />
                  {/* Icon-forward card: a 28×28 kind silhouette anchors the left column
                      and a small uppercase kind label sits under it; the right column lays name,
                      status and the restart/age badge on their own rows so nothing competes for
                      width. Health is carried by the .node-bg border + tint (see CSS), so a colored
                      stripe is redundant and was removed to reclaim left padding for the icon. */}
                  {/* Optically-centered icon: a full-box glyph inks ~y14–34, i.e. ~2px
                      above the card's geometric center (y30). Geometric centering measured
                      dead-on but *looked* bottom-heavy because the kind label hangs below with empty
                      space above — an icon with a caption beneath has to ride slightly high to read as
                      centered. The label tucks ~3px under the glyph. */}
                  <g class="node-icon node-icon-large" transform="translate(10,12) scale(2)">
                    {kindIcon(n.kind)}
                  </g>
                  <text class="node-kind" x="24" y="49" text-anchor="middle">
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
      {/* Bottom-left count overlay: at-a-glance namespace size, plus the active-filter subset
          when one is active ("4 of 23"). Active filters compose (search ∩ health ∩ kinds), so
          the count reflects what's actually lit on the canvas. Hidden when the canvas is empty —
          the empty-state already covers the message. */}
      <Show when={visibleNodes().length > 0}>
        <div class="topology-count" aria-live="polite" aria-atomic="true">
          <Show
            when={matches() || props.healthFilter || activeKinds()}
            fallback={
              <>
                {/* The Nodes view headlines pods (its grouped members), every other view headlines
                    resources — a baffling "182 resources" over a dozen pod bars is the count counting
                    a namespace inventory the capacity canvas never draws (see capacityShown). */}
                <Show
                  when={props.groupBy === 'nodes'}
                  fallback={<>{visibleNodes().length} resource{visibleNodes().length === 1 ? '' : 's'}</>}
                >
                  {shownPods().length} pod{shownPods().length === 1 ? '' : 's'}
                </Show>
                {/* Per-grouping summary: Kind grouping shows the kind count, Nodes
                    grouping shows the host count — each surfaces the dimension that grouping
                    actually exposes, so "is this dense?" reads without parsing the canvas. */}
                <Show when={props.groupBy === 'kind' && groups().length > 1}>
                  {' '}· {groups().length} kinds
                </Show>
                <Show when={props.groupBy === 'nodes' && capRows().length > 0}>
                  {' '}· {capRows().length} node{capRows().length === 1 ? '' : 's'}
                </Show>
              </>
            }
          >
            {/* The filtered count doubles as the frame-the-matches affordance — the same idiom as
                the search row's count button (a match count is clickable and frames its matches),
                because under a health/kind-only filter the search button is absent and this pill is
                the ONLY count, leaving a mouse operator no way to fly to off-screen matches. The
                button is INSIDE the aria-live pill (not a swapped element) so the live region
                survives filter toggles and keeps announcing count changes. */}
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
              {/* The bare "M of N" is clear visually but ambiguous read aloud; this sr-only suffix
                  gives the polite live announcement a noun. "match" (not "shown") because the count is
                  the true filter total — some matches may be folded into a collapse pill, not on canvas. */}
              <span class="sr-only"> {props.groupBy === 'nodes' ? 'pods' : 'resources'} match</span>
            </button>
          </Show>
        </div>
      </Show>
      {/* Hide the Fit button when there's nothing on canvas — it would just trigger a no-op against
          an empty layout, and the empty-state copy already explains what to do. */}
      <Show when={props.nodes.length > 0}>
      <button class="topology-fit" onClick={fitAll} title="Fit all resources in view">
        {/* Tiny "fit corners" glyph: four L-corners around an implied frame so the button reads
            as "frame the canvas" even before the eye lands on the word. */}
        <svg viewBox="0 0 12 12" width="11" height="11" aria-hidden="true">
          <path d="M 1 4 L 1 1 L 4 1 M 8 1 L 11 1 L 11 4 M 11 8 L 11 11 L 8 11 M 4 11 L 1 11 L 1 8" />
        </svg>
        Fit
      </button>
      </Show>
      {/* Capacity-bar hover tooltip. A fixed-position HTML card that follows the cursor while hovering a
          segment / fold / overhead slice, showing just that part's name + amount (the bars' own right
          labels already carry the use/req totals, so a full triple here would be redundant). Offset from
          the cursor and pointer-events:none so it never eats the hover. */}
      <Show when={capTip()}>
        {(t) => {
          const d = () => t().d
          // Flip the cursor-following tooltip to the cursor's other side near a viewport edge so it never
          // clips off-screen (hovering a far-right pod card / bottom node row used to push it past the
          // edge). Threshold uses the CSS max-width (360) + margin as the worst case, so even a wide
          // tooltip stays fully on-screen; the translate keeps the chosen corner anchored to the cursor.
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
