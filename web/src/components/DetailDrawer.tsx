import { createEffect, createMemo, createSignal, For, Show, untrack } from 'solid-js'
import { CLUSTER_SCOPE, resourceKind, streamEvents, type EventEntry } from '../api'
import { ExpandGlyph, kindFromRef, kindIcon } from '../icons'
import { nextRovingIndex } from '../rovingFocus'
import { relativeAge } from '../time'
import { useNow } from '../clock'
import type { KNode, Resources, ResourceUsage } from '../types'
import type { WorkloadUsage } from '../usageAggregate'
import LogViewer from './LogViewer'
import ManifestPanel from './ManifestPanel'
import ResourceSummary from './ResourceSummary'
import { isNarrowScreen } from '../screen'

interface Props {
  ctx: string
  node: KNode | null
  usage?: ResourceUsage
  workloadUsage?: WorkloadUsage
  hostCapacity?: Resources
  // Returns false when the resource is not in the current graph.
  onNavigateRef?: (kindSlashName: string) => boolean
  onGoToNode?: (host: string) => void
  canBack?: boolean
  onBack?: () => void
  onClose: () => void
  // The drawer then stays open on the last known state.
  deleted?: boolean
  // Percentages of the viewport width, not pixels.
  resizeWidth?: number
  resizeMin?: number
  resizeMax?: number
  onResizeStart?: (e: PointerEvent) => void
  onResizeTo?: (pct: number) => void
  onResizeReset?: () => void
}

type Tab = 'logs' | 'events' | 'manifest'
const TAB_LABELS: Record<Tab, string> = { logs: 'Logs', events: 'Events', manifest: 'Manifest' }


export default function DetailDrawer(props: Props) {
  // Keeps the last node during the exit animation, so that the panel does not empty while it slides out.
  const [displayNode, setDisplayNode] = createSignal<KNode | null>((prev) => props.node ?? prev ?? null)
  const nodeId = createMemo(() => displayNode()?.id)
  const open = createMemo(() => !!props.node)
  const [expanded, setExpanded] = createSignal(false)
  const EXIT_MS = 220
  // Set only when a closed drawer opens, which selects the default tab. Moving between resources
  // keeps the tab.
  let openedFresh = false
  createEffect(open, (isOpen, wasOpen) => {
    if (isOpen) {
      openedFresh = true
      return
    }
    if (!wasOpen) return
    // Without this, closing moves the focus to <body> (WCAG 2.4.3). On a phone, focusing the search
    // would open the on-screen keyboard.
    if (asideEl && asideEl.contains(document.activeElement)) {
      const target = isNarrowScreen()
        ? (document.querySelector('.sidebar-btn') as HTMLElement | null)
        : (document.querySelector('.topology-search input') as HTMLElement | null)
      target?.focus()
    }
    const exitTimer = setTimeout(() => {
      setDisplayNode(null)
      setExpanded(false)
    }, EXIT_MS)
    return () => clearTimeout(exitTimer)
  })

  const isPod = createMemo(() => displayNode()?.kind === 'Pod')
  // The server decides, because it also counts Pods that the displayed graph omits.
  const loggable = createMemo(() => !!displayNode()?.loggable)
  const tabs = createMemo<Tab[]>(() => (loggable() ? ['logs', 'events', 'manifest'] : ['events', 'manifest']))

  const [tab, setTab] = createSignal<Tab>('logs')

  const tabRefs: Partial<Record<Tab, HTMLButtonElement>> = {}
  // Removing the focused Logs tab moves the focus to <body> before the effect below runs, so
  // remember it here.
  let focusWasInLogs = false
  const onDrawerFocusIn = (e: FocusEvent) => {
    const target = e.target
    focusWasInLogs =
      target instanceof Element &&
      (target === tabRefs.logs || !!target.closest('#drawer-tabpanel-logs'))
  }
  const onDrawerFocusOut = (e: FocusEvent) => {
    const next = e.relatedTarget
    if (!(next instanceof Node) || !asideEl?.contains(next)) focusWasInLogs = false
  }
  const onTablistKey = (e: KeyboardEvent) => {
    const list = tabs()
    const next = nextRovingIndex(e.key, list.indexOf(tab()), list.length)
    if (next === null) return
    e.preventDefault()
    setTab(list[next])
    tabRefs[list[next]]?.focus()
  }
  let eventsPanelEl: HTMLDivElement | undefined
  createEffect(
    () => [nodeId(), loggable()] as const,
    ([id, canLog], previous) => {
      // This effect also runs while the drawer is empty, and a tab chosen then would stick.
      if (!id) return
      if (!canLog && untrack(tab) === 'logs' && focusWasInLogs) tabRefs.manifest?.focus()
      const fresh = openedFresh
      openedFresh = false
      setTab((cur) => {
        if (fresh) return canLog ? 'logs' : 'manifest'
        return cur === 'logs' && !canLog ? 'manifest' : cur
      })
      if (eventsPanelEl && id !== previous?.[0]) eventsPanelEl.scrollTop = 0
    },
  )

  // Keep the same object while the identity is the same. Every data tick rebuilds the node object,
  // and a new key would reopen the events stream and fetch the manifest again.
  const key = createMemo<{ ctx: string; ns: string; kind: string; name: string } | null>((prev) => {
    const n = displayNode()
    if (!n) return null
    // The server cannot route an empty {ns} segment, so cluster-scoped resources use the sentinel.
    const ns = n.namespace || CLUSTER_SCOPE
    const kind = resourceKind(n)
    if (prev && prev.ctx === props.ctx && prev.ns === ns && prev.kind === kind && prev.name === n.name) {
      return prev
    }
    return { ctx: props.ctx, ns, kind, name: n.name }
  })

  const [eventList, setEventList] = createSignal<EventEntry[]>([])
  const [eventsReceived, setEventsReceived] = createSignal(false)
  const [eventsErrored, setEventsErrored] = createSignal(false)
  createEffect(key, (k) => {
    if (!k) return
    setEventList([])
    setEventsReceived(false)
    setEventsErrored(false)
    return streamEvents(k.ctx, k.ns, k.kind, k.name, {
      events: (list) => {
        setEventList(list)
        setEventsReceived(true)
        setEventsErrored(false)
      },
      error: () => setEventsErrored(true),
    })
  })
  const eventCount = () => eventList().length
  const warnings = () => eventList().filter((e) => e.type === 'Warning').length
  const [warnOnly, setWarnOnly] = createSignal(() => {
    nodeId()
    return false
  })
  const shownEvents = () => (warnOnly() ? eventList().filter((e) => e.type === 'Warning') : eventList())

  // The expanded drawer covers the canvas, but the canvas controls stay in the tab order.
  // offsetParent is null for the controls of hidden tab panels.
  let asideEl: HTMLElement | undefined
  const onDrawerKeyDown = (e: KeyboardEvent) => {
    if (e.key !== 'Tab' || !expanded() || !asideEl) return
    const focusable = [
      ...asideEl.querySelectorAll<HTMLElement>(
        'a[href], button:not([disabled]), input:not([disabled]), select:not([disabled]), textarea:not([disabled]), [tabindex]:not([tabindex="-1"])',
      ),
    ].filter((el) => el.offsetParent !== null)
    if (focusable.length === 0) return
    const first = focusable[0]
    const last = focusable[focusable.length - 1]
    const active = document.activeElement
    if (e.shiftKey && active === first) {
      e.preventDefault()
      last.focus()
    } else if (!e.shiftKey && active === last) {
      e.preventDefault()
      first.focus()
    }
  }

  return (
    <Show when={displayNode()}>
      {(node) => (
        <aside
          ref={asideEl}
          class={['drawer', { exiting: !open(), expanded: expanded() }]}
          onKeyDown={onDrawerKeyDown}
          onFocusIn={onDrawerFocusIn}
          onFocusOut={onDrawerFocusOut}
          aria-label={`${node().kind} ${node().name} details`}
        >
          <Show when={props.onResizeStart && !expanded()}>
            <div
              class="drawer-resizer"
              role="separator"
              tabindex="0"
              aria-orientation="vertical"
              aria-label="Resize the details panel"
              aria-valuemin={props.resizeMin}
              aria-valuemax={props.resizeMax}
              aria-valuenow={props.resizeWidth}
              onPointerDown={(e) => props.onResizeStart?.(e)}
              onDblClick={() => props.onResizeReset?.()}
              onKeyDown={(e) => {
                const step = e.shiftKey ? 4 : 1 // percentage points
                const w = props.resizeWidth ?? 0
                if (e.key === 'ArrowLeft') { e.preventDefault(); props.onResizeTo?.(w + step) }
                else if (e.key === 'ArrowRight') { e.preventDefault(); props.onResizeTo?.(w - step) }
                else if (e.key === 'Home') { e.preventDefault(); props.onResizeTo?.(props.resizeMin ?? w) }
                else if (e.key === 'End') { e.preventDefault(); props.onResizeTo?.(props.resizeMax ?? w) }
              }}
            />
          </Show>
          <Show when={props.deleted}>
            {/* Outside the header, because the summary would shrink to 0px in its wrapping flex row. */}
            <div class="drawer-deleted" role="status" aria-live="polite">
              Deleted from the cluster — showing its last known state.
            </div>
          </Show>
          <header class="drawer-header">
            <ResourceSummary
              node={node()}
              usage={props.usage}
              workloadUsage={props.workloadUsage}
              hostCapacity={props.hostCapacity}
              onGoToNode={props.onGoToNode}
            />
            <div class="drawer-actions">
              <Show when={props.canBack && props.onBack}>
                <button
                  class="drawer-back"
                  type="button"
                  title="Back to previous resource"
                  aria-label="Back to previous resource"
                  onClick={() => props.onBack!()}
                >
                  <svg viewBox="0 0 14 14" width="13" height="13" aria-hidden="true">
                    <path d="M 9 2 L 4 7 L 9 12" fill="none" stroke="currentColor" stroke-width="1.7" stroke-linecap="round" stroke-linejoin="round" />
                  </svg>
                </button>
              </Show>
              <button
                class="drawer-share"
                title="Copy share link"
                aria-label="Copy share link to this resource"
                onClick={async (e) => {
                  // The browser clears currentTarget when the handler returns, so read it before `await`.
                  const el = e.currentTarget as HTMLButtonElement
                  try {
                    await navigator.clipboard.writeText(window.location.href)
                    el.classList.add('copied')
                    setTimeout(() => el.classList.remove('copied'), 1100)
                  } catch {
                    /* clipboard unavailable */
                  }
                }}
              >
                <svg viewBox="0 0 14 14" width="13" height="13" aria-hidden="true">
                  <path d="M 5 7 Q 5 4 8 4 H 10 Q 13 4 13 7 Q 13 10 10 10" fill="none" stroke="currentColor" stroke-width="1.4" stroke-linecap="round" />
                  <path d="M 9 7 Q 9 10 6 10 H 4 Q 1 10 1 7 Q 1 4 4 4" fill="none" stroke="currentColor" stroke-width="1.4" stroke-linecap="round" />
                </svg>
              </button>
              <button class="drawer-close" onClick={() => props.onClose()} title="Close" aria-label="Close details">
                ×
              </button>
            </div>
          </header>

          {/* The full-screen button is outside the tablist, so that it is not announced as a tab. */}
          <div class="drawer-tabbar">
            <nav class="drawer-tabs" role="tablist" aria-label="Resource details" onKeyDown={onTablistKey}>
              <For each={tabs()}>
                {(t) => (
                  <button
                    ref={(el) => (tabRefs[t] = el)}
                    role="tab"
                    id={`drawer-tab-${t}`}
                    aria-controls={`drawer-tabpanel-${t}`}
                    aria-selected={`${tab() === t}`}
                    tabindex={tab() === t ? 0 : -1}
                    class={{ active: tab() === t }}
                    onClick={() => setTab(t)}
                  >
                    {TAB_LABELS[t]}
                    <Show when={t === 'events' && !eventsErrored() && eventCount() > 0}>
                      <span class={['tab-badge', { warn: warnings() > 0 }]}>
                        {eventCount() > 99 ? '99+' : eventCount()}
                      </span>
                    </Show>
                  </button>
                )}
              </For>
            </nav>
            <button
              type="button"
              class={['drawer-fullscreen', { active: expanded() }]}
              aria-pressed={`${expanded()}`}
              title={expanded() ? 'Restore panel size' : 'Expand to fill the canvas'}
              aria-label={expanded() ? 'Restore panel size' : 'Expand to fill the canvas'}
              onClick={() => setExpanded((v) => !v)}
            >
              <svg viewBox="0 0 14 14" width="12" height="12" aria-hidden="true">
                <ExpandGlyph expanded={expanded()} />
              </svg>
              {expanded() ? 'restore' : 'full screen'}
            </button>
          </div>

          <Show when={loggable()}>
            {/* Hidden, not unmounted, so that the stream and its lines survive a tab change. */}
            <div
              class={['logs-panel', { hidden: tab() !== 'logs' }]}
              role="tabpanel"
              id="drawer-tabpanel-logs"
              aria-labelledby="drawer-tab-logs"
            >
              <LogViewer
                ctx={props.ctx}
                namespace={node().namespace ?? ''}
                kind={resourceKind(node())}
                name={node().name}
                aggregated={!isPod()}
                containers={node().containers ?? []}
                initContainers={node().initContainers ?? []}
                ephemeralContainers={node().ephemeralContainers ?? []}
                restarts={node().restarts ?? 0}
                status={node().status}
                neverRan={
                  // An active first run can appear before lastRun is set.
                  (node().kind === 'CronJob' || node().kind === 'CronWorkflow') &&
                  !node().lastRun &&
                  (node().active ?? 0) === 0
                }
                visible={tab() === 'logs'}
              />
            </div>
          </Show>

          <div
            class={['events-panel', { hidden: tab() !== 'events' }]}
            ref={eventsPanelEl}
            role="tabpanel"
            id="drawer-tabpanel-events"
            aria-labelledby="drawer-tab-events"
          >
            {/* EventSource hides the HTTP status, so a 403 looks like any other failure. */}
            <Show when={eventsReceived() || eventsErrored()} fallback={<div class="drawer-loading">loading…</div>}>
              <Show
                when={!eventsErrored()}
                fallback={<div class="events-empty">Couldn't load events.</div>}
              >
                <Show when={eventCount() > 0 && warnings() > 0 && warnings() < eventCount()}>
                  <div class="events-filter">
                    <button
                      class={['events-filter-chip', { active: warnOnly() }]}
                      aria-pressed={`${warnOnly()}`}
                      onClick={() => setWarnOnly((v) => !v)}
                      title={warnOnly() ? 'Show all events' : 'Show only Warning events'}
                    >
                      Warnings only
                      <span class="events-filter-count">{warnings()}</span>
                    </button>
                  </div>
                </Show>
                <Show
                  when={shownEvents().length > 0}
                  fallback={
                    <div class="events-empty">
                      {warnOnly() ? 'No warnings.' : 'No recent events.'}
                      <Show when={!warnOnly()}>
                        <span class="events-empty-hint">Kubernetes keeps events for about an hour, so older ones expire.</span>
                      </Show>
                    </div>
                  }
                >

                  <ul class="event-list">
                    <For each={shownEvents()}>
                      {(ev) => {
                        const showSource = () => !!ev.source && ev.source !== `${node().kind}/${node().name}`
                        const sourceBody = () => (
                          <>
                            <svg class="drawer-kind-icon" viewBox="0 0 14 14" width="11" height="11" aria-hidden="true">
                              {kindIcon(kindFromRef(ev.source!))}
                            </svg>
                            {ev.source!.split('/').pop()}
                          </>
                        )
                        return (
                          <li
                            class={['event-item', { warning: ev.type === 'Warning' }]}
                            // navigator.clipboard is undefined on plain HTTP, so keep the whole chain optional.
                            title="Alt-click to copy this event"
                            onClick={(e) => {
                              if (!e.altKey) return
                              const el = e.currentTarget as HTMLElement
                              const src = showSource() ? `${ev.source} | ` : ''
                              navigator.clipboard
                                ?.writeText(`${src}${ev.reason}: ${ev.message}`)
                                ?.then(() => {
                                  el.classList.add('copied')
                                  setTimeout(() => el.classList.remove('copied'), 700)
                                })
                                ?.catch(() => {})
                            }}
                          >
                            <div class="event-head">
                              <span class="event-reason">{ev.reason}</span>
                              <Show when={ev.count > 1}>
                                <span class="event-count" title={`Happened ${ev.count} times — Kubernetes folds repeats into one event`}>×{ev.count}</span>
                              </Show>
                              <Show when={showSource()}>
                                {props.onNavigateRef ? (
                                  <button
                                    class="event-source"
                                    title={`Go to ${ev.source}`}
                                    // Alt-click copies the event instead.
                                    onClick={(e) => { if (e.altKey) return; props.onNavigateRef!(ev.source!) }}
                                  >
                                    {sourceBody()}
                                  </button>
                                ) : (
                                  <span class="event-source" title={`from ${ev.source}`}>
                                    {sourceBody()}
                                  </span>
                                )}
                              </Show>
                              <span class="event-age" title={ev.last}>
                                {relativeAge(ev.last, useNow())}
                              </span>
                            </div>
                            <div class="event-message">{ev.message}</div>
                          </li>
                        )
                      }}
                    </For>
                  </ul>
                </Show>
              </Show>
            </Show>
          </div>

          <ManifestPanel resKey={key()} nodeId={displayNode()?.id} active={tab() === 'manifest'} />
        </aside>
      )}
    </Show>
  )
}
