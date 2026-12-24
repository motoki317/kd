import { createEffect, createMemo, createSignal, createStore, Errored, lazy, Loading, Match, onCleanup, onFlush, onSettled, Show, Switch, untrack } from 'solid-js'
import { CLUSTER_SCOPE } from './api'
import { showCommitChip } from './buildInfo'
import { emptyState, type GraphState } from './graphState'
import { uniqueSelection } from './nav'
import { namespaceLabel } from './ns'
import type { Capacity, Health } from './types'
import { readRawPref, writePref } from './prefs'
import Sidebar from './components/Sidebar'
import Topology from './components/Topology'
// The drawer is useful only after a selection, so its chunk stays out of the render-blocking
// bundle.
const DetailDrawer = lazy(() => import('./components/DetailDrawer'))
import ContextSwitcher from './components/ContextSwitcher'
import { applyTheme, loadThemePref, nextThemePref, saveThemePref, type ThemePref } from './theme'
import { isNarrowScreen, NARROW_SCREEN_QUERY } from './screen'
import { createAppKeyboard } from './appKeyboard'
import { createClusterSession } from './clusterSession'
import { createGraphSubscription } from './graphSubscription'
import { createSelectionDetails } from './selection'
import { createSidebarHealth } from './sidebarHealth'
import { DEFAULT_RELS } from './relationships'
import { createUrlState, createUrlSync } from './urlState'

export default function App() {
  const {
    ctx,
    setCtx,
    namespace,
    setNamespace,
    groupBy,
    setGroupBy,
    relFilter,
    setRelFilter,
    toggleRel,
    capResource,
    setCapResource,
    showOrphaned,
    setShowOrphaned,
    kindFilter,
    setKindFilter,
    toggleKind,
    initialSel,
  } = createUrlState()

  const {
    contextsError,
    refetchContexts,
    contextsInfo,
    authFailed,
    namespacesError,
    namespacesLoading,
    refetchNamespaces,
    mergedNamespaces,
    recordSummary,
    noNamespaces,
    connState,
    setConnState,
    connected,
    nsFlash,
    jumpToTrouble,
    nsNotice,
    setNsNotice,
  } = createClusterSession({ ctx, setCtx, namespace, setNamespace })

  const [selectedId, setSelectedId] = createSignal<string | null>(null)

  const [selectionHistory, setSelectionHistory] = createSignal<string[]>([])
  // Use it for a jump that the drawer's back button must undo. Deselection, URL restore, and
  // arrow-key steps call setSelectedId directly.
  const selectAndRemember = (next: string) => {
    const prev = selectedId()
    if (prev && prev !== next) setSelectionHistory((h) => [...h, prev])
    setSelectedId(next)
  }
  const goBackSelection = () => {
    const h = selectionHistory()
    if (h.length === 0) return false
    const prev = h[h.length - 1]
    setSelectionHistory(h.slice(0, -1))
    setSelectedId(prev)
    return true
  }

  const [healthFilter, setHealthFilter] = createSignal<Health | null>(null)
  const [search, setSearch] = createSignal('')
  const [showHelp, setShowHelp] = createSignal(false)
  // Without a saved preference, leave the phone canvas unobstructed.
  const [sidebarHidden, setSidebarHidden] = createSignal(
    (readRawPref('kd:sidebarHidden') ?? (isNarrowScreen() ? '1' : '0')) === '1',
  )
  createEffect(sidebarHidden, (hidden) => writePref('kd:sidebarHidden', hidden ? '1' : '0'))
  const SIDEBAR_MIN = 180
  const SIDEBAR_MAX = 480
  const clampSidebar = (w: number) => Math.max(SIDEBAR_MIN, Math.min(SIDEBAR_MAX, Math.round(w)))
  const [sidebarWidth, setSidebarWidth] = createSignal(clampSidebar(Number(readRawPref('kd:sidebarWidth')) || 230))
  createEffect(sidebarWidth, (width) => writePref('kd:sidebarWidth', String(width)))
  // Window listeners keep tracking a fast drag that outruns the 6px handle.
  const startDrag = (e: PointerEvent, onDelta: (dx: number) => void) => {
    e.preventDefault()
    const startX = e.clientX
    const onMove = (ev: PointerEvent) => onDelta(ev.clientX - startX)
    // The OS can take over a touch gesture and fire only pointercancel. Without it the listeners
    // leak and the page keeps the resize cursor.
    const onUp = () => {
      window.removeEventListener('pointermove', onMove)
      window.removeEventListener('pointerup', onUp)
      window.removeEventListener('pointercancel', onUp)
      document.body.classList.remove('resizing-col')
    }
    window.addEventListener('pointermove', onMove)
    window.addEventListener('pointerup', onUp)
    window.addEventListener('pointercancel', onUp)
    document.body.classList.add('resizing-col')
  }
  const startSidebarResize = (e: PointerEvent) => {
    const startW = sidebarWidth()
    startDrag(e, (dx) => setSidebarWidth(clampSidebar(startW + dx)))
  }
  // A viewport percentage, because a fixed pixel width looks tiny on a wide monitor. The pixel
  // floor keeps logs readable on a small one, and drawer.css reserves --canvas-min at the top end.
  const DRAWER_MIN_PX = 360
  const DRAWER_MIN_PCT = 15
  const DRAWER_MAX_PCT = 50
  const DRAWER_DEFAULT_PCT = 45
  const clampDrawer = (p: number) => Math.max(DRAWER_MIN_PCT, Math.min(DRAWER_MAX_PCT, p))
  const [drawerPct, setDrawerPct] = createSignal(clampDrawer(Number(readRawPref('kd:drawerPct')) || DRAWER_DEFAULT_PCT))
  createEffect(drawerPct, (pct) => writePref('kd:drawerPct', String(pct)))
  const startDrawerResize = (e: PointerEvent) => {
    const startPct = drawerPct()
    const pxPerVw = window.innerWidth / 100
    startDrag(e, (dx) => setDrawerPct(clampDrawer(startPct - dx / pxPerVw)))
  }
  // Reactive, unlike isNarrowScreen(), because `inert` below must follow a resize.
  const [narrowScreen, setNarrowScreen] = createSignal(isNarrowScreen())
  if (typeof matchMedia === 'function') {
    const mq = matchMedia(NARROW_SCREEN_QUERY)
    const onMq = () => setNarrowScreen(mq.matches)
    mq.addEventListener('change', onMq)
    onCleanup(() => mq.removeEventListener('change', onMq))
  }
  const [themePref, setThemePref] = createSignal<ThemePref>(loadThemePref())
  createEffect(themePref, (pref) => {
    saveThemePref(pref)
    applyTheme(pref)
    if (pref !== 'system' || typeof matchMedia !== 'function') return
    const mq = matchMedia('(prefers-color-scheme: dark)')
    const onChange = () => applyTheme('system')
    mq.addEventListener('change', onChange)
    return () => mq.removeEventListener('change', onChange)
  })
  const [graph, setGraph] = createStore<GraphState>(emptyState())
  const [capacity, setCapacity] = createSignal<Capacity | null>(null)

  const nodes = createMemo(() => Object.values(graph.nodes))
  const edges = createMemo(() => graph.edges)
  const {
    capById,
    selectedNode,
    selectedUsage,
    selectedWorkloadUsage,
    selectedHostCapacity,
    selectionAnnouncement,
    drawerNode,
    selectionDeleted,
  } = createSelectionDetails({ selectedId, graph, capacity, nodes, live: connected })

  // Once mounted, the drawer stays mounted: its slide-out animation needs the node after
  // deselection, which `<Show when={selected}>` would remove.
  const [drawerMounted, setDrawerMounted] = createSignal(false)
  onSettled(() => {
    const ric = (globalThis as { requestIdleCallback?: (cb: () => void) => void }).requestIdleCallback
    if (ric) ric(() => setDrawerMounted(true))
    else setTimeout(() => setDrawerMounted(true), 200)
  })

  // "Kind/name" from the URL, because UIDs change when a resource is recreated.
  let pendingSel = initialSel
  const linkedCtx = untrack(ctx)
  const linkedNamespace = untrack(namespace)

  createUrlSync({ ctx, contextsInfo, namespace, groupBy, relFilter, capResource, showOrphaned, kindFilter, selectedNode })

  createEffect(() => {
    const parts: string[] = []
    if (namespace()) parts.push(namespaceLabel(namespace()!))
    if (ctx() && contextsInfo()?.enabled) parts.push(ctx()!)
    parts.push('kd')
    return parts.join(' · ')
  }, (title) => {
    document.title = title
  })

  // The Nodes view can link to a Pod that only the capacity feed holds.
  createEffect(
    () => {
      if (!pendingSel) return null
      // Once the operator selects something or leaves the linked place, a late match would steal
      // the selection.
      const left = (linkedCtx && ctx() !== linkedCtx) || (linkedNamespace && namespace() !== linkedNamespace)
      const match = uniqueSelection([...nodes(), ...capById().values()], pendingSel, namespace())
      return { stale: !!selectedId() || !!left, id: match?.id }
    },
    (link) => {
      if (!link || (!link.stale && !link.id)) return
      if (!link.stale) setSelectedId(link.id!)
      pendingSel = null
    },
  )

  // The dot animates once per event. An endless animation costs about 5% CPU on an idle page.
  let connDotRef: HTMLSpanElement | undefined
  let lastPing = 0
  const pingLive = () => {
    const el = connDotRef
    if (!el || !el.isConnected) return
    // A busy cluster patches faster than the 0.5 s ping, which would keep the animation running all
    // the time.
    const t = performance.now()
    if (t - lastPing < 1000) return
    lastPing = t
    el.classList.remove('conn-ping')
    void el.offsetWidth // restarts the animation
    el.classList.add('conn-ping')
  }

  const { setReconnectTick } = createGraphSubscription({
    ctx,
    namespace,
    selectedId,
    setSelectedId,
    setSearch,
    setHealthFilter,
    setKindFilter,
    setSelectionHistory,
    setGraph,
    recordSummary,
    capacity,
    setCapacity,
    connState,
    setConnState,
    // After a reconnect, the dot exists only once the "live" state is in the DOM.
    onLiveData: () => onFlush(pingLive),
    refetchContexts,
    pendingSel: () => pendingSel,
    clearPendingSel: () => {
      pendingSel = null
    },
  })

  const { sidebarNs } = createSidebarHealth({ mergedNamespaces })

  const { searchRef } = createAppKeyboard({
    nodes,
    search,
    setSearch,
    healthFilter,
    setHealthFilter,
    kindFilter,
    setKindFilter,
    selectedId,
    setSelectedId,
    showHelp,
    setShowHelp,
  })

  return (
    <div class="app">
      <header class="topbar">
        <button
          class="sidebar-btn"
          type="button"
          aria-expanded={`${!sidebarHidden()}`}
          aria-controls="ns-sidebar"
          title={sidebarHidden() ? 'Show the namespace sidebar' : 'Hide the namespace sidebar'}
          aria-label={sidebarHidden() ? 'Show the namespace sidebar' : 'Hide the namespace sidebar'}
          onClick={() => setSidebarHidden((v) => !v)}
        >
          <svg viewBox="0 0 24 24" width="16" height="16" aria-hidden="true">
            <rect x="3" y="4.5" width="18" height="15" rx="2" />
            <line x1="9.5" y1="4.5" x2="9.5" y2="19.5" />
          </svg>
        </button>
        <button
          class="brand"
          type="button"
          title="Reset to the default view"
          aria-label="Reset to default view"
          onClick={() => {
            setGroupBy('relationship')
            setRelFilter(DEFAULT_RELS())
            setSearch('')
            setHealthFilter(null)
            setKindFilter(new Set<string>())
            setSelectedId(null)
          }}
        >
          <svg class="brand-mark" viewBox="0 0 16 16" width="20" height="20" aria-hidden="true">
            <rect x="5" y="2" width="6" height="2.4" rx="1" />
            <rect x="3" y="6.6" width="10" height="2.4" rx="1" />
            <rect x="1" y="11.2" width="14" height="2.4" rx="1" />
          </svg>
          <span class="brand-text">kd</span>
        </button>
        <ContextSwitcher info={contextsInfo()} current={ctx()} onSelect={setCtx} />
        <Show when={namespace()}>
          <span class="crumb">
            <span class="crumb-sep">›</span>
            <Show when={namespace() === CLUSTER_SCOPE}>
              <svg class="crumb-cluster-icon" viewBox="0 0 12 12" width="11" height="11" aria-hidden="true">
                <rect x="1" y="2.5" width="10" height="7" rx="1" />
                <line x1="1" y1="6" x2="11" y2="6" />
                <circle cx="2.8" cy="4.2" r="0.5" fill="currentColor" />
                <circle cx="2.8" cy="8" r="0.5" fill="currentColor" />
              </svg>
            </Show>
            <span class={['crumb-ns', { 'crumb-ns-cluster': namespace() === CLUSTER_SCOPE }]}>
              {namespaceLabel(namespace()!)}
            </span>
          </span>
        </Show>
        <div class="topbar-spacer" />
        {/* The next automatic retry can be 30 s away, so the pill is a manual retry.
            Without a namespace no stream opens, and "connecting…" would never end. */}
        <Show when={!noNamespaces() && !authFailed()}>
        <Show
          when={connState() === 'offline'}
          fallback={
            <span
              ref={connDotRef}
              class={['conn', { live: connState() === 'live', connecting: connState() === 'connecting' }]}
              role="status"
              aria-live="polite"
              title={
                connState() === 'live'
                  ? 'Live — the view updates as the cluster changes'
                  : connState() === 'stale'
                    ? 'kd cannot reach the cluster API. The view shows the last known state and updates when the API answers.'
                    : 'Connecting to the cluster'
              }
            >
              {connState() === 'live' ? 'live' : connState() === 'stale' ? 'cluster unreachable' : 'connecting…'}
            </span>
          }
        >
          <button
            class="conn conn-retry"
            type="button"
            aria-label="Reconnect to the cluster"
            title="Offline — click to reconnect"
            onClick={() => {
              // Without a namespace the graph stream has nothing to reopen, so retry the failed
              // lists too.
              if (contextsError()) refetchContexts()
              if (namespacesError()) refetchNamespaces()
              setReconnectTick((n) => n + 1)
            }}
          >
            offline · retry
          </button>
        </Show>
        </Show>
        <button
          class="theme-btn"
          type="button"
          onClick={() => setThemePref((p) => nextThemePref(p))}
          title={`Theme: ${themePref()} — click for ${nextThemePref(themePref())}`}
          aria-label={`Theme: ${themePref()}. Click to switch to ${nextThemePref(themePref())}.`}
        >
          <Switch>
            <Match when={themePref() === 'light'}>
              <svg viewBox="0 0 24 24" width="16" height="16" aria-hidden="true">
                <circle cx="12" cy="12" r="4.2" />
                <g stroke-linecap="round">
                  <line x1="12" y1="2.5" x2="12" y2="5" />
                  <line x1="12" y1="19" x2="12" y2="21.5" />
                  <line x1="2.5" y1="12" x2="5" y2="12" />
                  <line x1="19" y1="12" x2="21.5" y2="12" />
                  <line x1="5.4" y1="5.4" x2="7.1" y2="7.1" />
                  <line x1="16.9" y1="16.9" x2="18.6" y2="18.6" />
                  <line x1="5.4" y1="18.6" x2="7.1" y2="16.9" />
                  <line x1="16.9" y1="7.1" x2="18.6" y2="5.4" />
                </g>
              </svg>
            </Match>
            <Match when={themePref() === 'dark'}>
              <svg viewBox="0 0 24 24" width="16" height="16" aria-hidden="true">
                <path d="M20 14.5A8 8 0 0 1 9.5 4a7 7 0 1 0 10.5 10.5z" />
              </svg>
            </Match>
            <Match when={themePref() === 'system'}>
              <svg viewBox="0 0 24 24" width="16" height="16" aria-hidden="true">
                <circle cx="12" cy="12" r="8.5" />
                <path d="M12 3.5a8.5 8.5 0 0 1 0 17z" fill="currentColor" stroke="none" />
              </svg>
            </Match>
          </Switch>
        </button>
        <button class="help-btn" onClick={() => setShowHelp((s) => !s)} title="Keyboard shortcuts (?)" aria-label="Show keyboard shortcuts">
          ?
        </button>
      </header>

      {/* Not a child of the topbar: a full-width strip in that wrapping flex row collapses the
          items beside it. */}
      <Show when={nsNotice()}>
        <div class="ns-notice" role="status">
          {nsNotice()}
          <button class="ns-notice-close" aria-label="Dismiss" onClick={() => setNsNotice(null)}>
            ×
          </button>
        </div>
      </Show>

      <div class={['body', { 'sidebar-collapsed': sidebarHidden() }]} style={{ '--sidebar-w': `${sidebarWidth()}px`, '--drawer-w': `clamp(${DRAWER_MIN_PX}px, ${drawerPct()}vw, ${DRAWER_MAX_PCT}vw)` }}>
        <Sidebar
          namespaces={sidebarNs}
          selected={namespace()}
          onSelect={(name) => {
            setNamespace(name)
            // On a phone the sidebar covers the topology that the operator picked the namespace
            // for.
            if (isNarrowScreen()) setSidebarHidden(true)
          }}
          loading={namespacesLoading()}
          failed={namespacesError() && sidebarNs.length === 0}
          onRetry={() => refetchNamespaces()}
          flash={nsFlash()}
          onJumpToTrouble={jumpToTrouble}
        />
        {/* A focusable separator (WAI-ARIA window splitter), so the arrow keys, Home, and End
            also resize it. */}
        <Show when={!sidebarHidden()}>
          <div
            class="sidebar-resizer"
            role="separator"
            tabindex="0"
            aria-orientation="vertical"
            aria-label="Resize the namespace sidebar"
            aria-valuemin={SIDEBAR_MIN}
            aria-valuemax={SIDEBAR_MAX}
            aria-valuenow={sidebarWidth()}
            onPointerDown={startSidebarResize}
            onDblClick={() => setSidebarWidth(230)}
            onKeyDown={(e) => {
              const step = e.shiftKey ? 32 : 8
              if (e.key === 'ArrowLeft') { e.preventDefault(); setSidebarWidth((w) => clampSidebar(w - step)) }
              else if (e.key === 'ArrowRight') { e.preventDefault(); setSidebarWidth((w) => clampSidebar(w + step)) }
              else if (e.key === 'Home') { e.preventDefault(); setSidebarWidth(SIDEBAR_MIN) }
              else if (e.key === 'End') { e.preventDefault(); setSidebarWidth(SIDEBAR_MAX) }
            }}
          />
        </Show>
        {/* On a phone the sidebar covers the canvas, so the covered controls must leave the Tab
            order. */}
        <main class="main" inert={narrowScreen() && !sidebarHidden()}>
          <Topology
            nodes={nodes()}
            edges={edges()}
            selectedId={selectedId()}
            healthFilter={healthFilter()}
            kindFilter={kindFilter()}
            onKindFilter={toggleKind}
            onHealthFilter={(h) => setHealthFilter(h)}
            onClearFilters={() => {
              setSearch('')
              setHealthFilter(null)
              setKindFilter(new Set<string>())
            }}
            connected={connected()}
            offline={connState() === 'offline'}
            noAccess={noNamespaces()}
            authFailed={authFailed()}
            offlineReason={contextsInfo()?.contexts.find((c) => c.name === ctx())?.error}
            groupBy={groupBy()}
            onGroupBy={setGroupBy}
            capResource={capResource()}
            onCapResource={setCapResource}
            relFilter={relFilter()}
            onRelFilter={toggleRel}
            showOrphaned={showOrphaned()}
            onShowOrphaned={setShowOrphaned}
            scope={`${ctx() ?? ''}/${namespace() ?? ''}`}
            namespace={namespace() ?? ''}
            capacity={capacity()}
            search={search()}
            onSearch={setSearch}
            searchRef={searchRef}
            onSelect={setSelectedId}
            onDeselect={() => setSelectedId(null)}
          />
          <Show when={drawerMounted() || drawerNode()}>
          {/* A tab that outlives a redeploy cannot load the chunk. It loses the drawer, not the
              page. */}
          <Errored fallback={(err) => void console.error('drawer:', err())}>
          <Loading>
          <DetailDrawer
            ctx={ctx() ?? ''}
            node={drawerNode()}
            deleted={selectionDeleted()}
            usage={selectedUsage()}
            workloadUsage={selectedWorkloadUsage()}
            hostCapacity={selectedHostCapacity()}
            onNavigateRef={(ref) => {
              const match = uniqueSelection(Object.values(graph.nodes), ref)
              if (match) selectAndRemember(match.id)
              return !!match
            }}
            // The namespace graph never holds a Node, so find it in the capacity feed.
            onGoToNode={(host) => {
              setGroupBy('nodes')
              const node = [...capById().values()].find((n) => n.kind === 'Node' && n.name === host)
              if (node) selectAndRemember(node.id)
            }}
            canBack={selectionHistory().length > 0}
            onBack={goBackSelection}
            onClose={() => setSelectedId(null)}
            resizeWidth={Math.round(drawerPct())}
            resizeMin={DRAWER_MIN_PCT}
            resizeMax={DRAWER_MAX_PCT}
            onResizeStart={startDrawerResize}
            onResizeTo={(p) => setDrawerPct(clampDrawer(p))}
            onResizeReset={() => setDrawerPct(DRAWER_DEFAULT_PCT)}
          />
          </Loading>
          </Errored>
          </Show>
        </main>
      </div>

      {/* Always present: screen readers do not reliably announce a live region that is inserted
          with its text. */}
      <div class="sr-only" role="status" aria-live="polite">
        {selectionAnnouncement()}
      </div>

      <Show when={showHelp()}>
        <div class="help-backdrop" onClick={() => setShowHelp(false)}>
          <div class="help-panel" role="dialog" aria-label="Help" onClick={(e) => e.stopPropagation()}>
            <div class="help-about">
              <svg class="help-logo" viewBox="0 0 16 16" width="30" height="30" aria-hidden="true">
                <rect x="5" y="2" width="6" height="2.4" rx="1" />
                <rect x="3" y="6.6" width="10" height="2.4" rx="1" />
                <rect x="1" y="11.2" width="14" height="2.4" rx="1" />
              </svg>
              <div class="help-about-body">
                <div class="help-about-name">
                  kd
                  <a
                    class="help-gh"
                    href="https://github.com/motoki317/kd"
                    target="_blank"
                    rel="noopener noreferrer"
                    aria-label="kd on GitHub (opens in a new tab)"
                    title="kd on GitHub"
                  >
                    <svg class="help-gh-icon" viewBox="0 0 16 16" aria-hidden="true">
                      <path
                        fill="currentColor"
                        d="M8 0C3.58 0 0 3.58 0 8c0 3.54 2.29 6.53 5.47 7.59.4.07.55-.17.55-.38 0-.19-.01-.82-.01-1.49-2.01.37-2.53-.49-2.69-.94-.09-.23-.48-.94-.82-1.13-.28-.15-.68-.52-.01-.53.63-.01 1.08.58 1.23.82.72 1.21 1.87.87 2.33.66.07-.52.28-.87.51-1.07-1.78-.2-3.64-.89-3.64-3.95 0-.87.31-1.59.82-2.15-.08-.2-.36-1.02.08-2.12 0 0 .67-.21 2.2.82.64-.18 1.32-.27 2-.27.68 0 1.36.09 2 .27 1.53-1.04 2.2-.82 2.2-.82.44 1.1.16 1.92.08 2.12.51.56.82 1.27.82 2.15 0 3.07-1.87 3.75-3.65 3.95.29.25.54.73.54 1.48 0 1.07-.01 1.93-.01 2.2 0 .21.15.46.55.38A8.013 8.013 0 0 0 16 8c0-4.42-3.58-8-8-8z"
                      />
                    </svg>
                  </a>
                </div>
                <p class="help-about-desc">
                  A human-friendly, read-only, live Kubernetes dashboard for cluster operators and
                  application developers.
                </p>
                <Show when={contextsInfo()?.build}>
                  {(build) => (
                    <div class="help-build">
                      <span class="help-build-version">{build().version}</span>
                      <Show when={showCommitChip(build())}>
                        <span class="help-build-commit" title={build().commit}>
                          {build().commit.slice(0, 9)}
                        </span>
                      </Show>
                    </div>
                  )}
                </Show>
              </div>
            </div>
            <h3>Keyboard</h3>
            <ul class="help-keys">
              <li>
                <span class="help-key"><kbd>/</kbd></span> Search resources
              </li>
              <li>
                <span class="help-key"><kbd>↓</kbd> <kbd>↑</kbd></span> Step through resources, troubled first
              </li>
              <li>
                <span class="help-key"><kbd>Esc</kbd></span> Back out — close, then clear filters
              </li>
              <li>
                <span class="help-key"><kbd>?</kbd></span> This help
              </li>
            </ul>
            <h3>Lines on the map</h3>
            <ul class="help-edges">
              <li>
                <svg viewBox="0 0 36 10" width="36" height="10" aria-hidden="true">
                  <line x1="0" y1="5" x2="28" y2="5" stroke="var(--edge-color)" stroke-width="2" />
                  <path d="M 28 1.5 L 34 5 L 28 8.5 z" fill="var(--edge-color)" />
                </svg>
                Owns — a controller and what it manages
              </li>
              <li>
                <svg viewBox="0 0 36 10" width="36" height="10" aria-hidden="true">
                  <line x1="0" y1="5" x2="28" y2="5" stroke="var(--edge-color)" stroke-width="1.4" stroke-dasharray="5 4" />
                  <path d="M 28 1.5 L 34 5 L 28 8.5 z" fill="var(--edge-color)" />
                </svg>
                Any other link — hover an edge to see which
              </li>
            </ul>
          </div>
        </div>
      </Show>
    </div>
  )
}
