import { createEffect, createMemo, createSignal, For, Show } from 'solid-js'
import { CLUSTER_SCOPE, type NamespaceInfo } from '../api'
import { healthColor, healthHint, healthSeverity, healthTextColor } from '../health'

interface Props {
  namespaces: NamespaceInfo[]
  selected: string | null
  onSelect: (ns: string) => void
  loading: boolean
  failed: boolean
  onRetry?: () => void
  // Changes when the app jumps to a namespace. A row that the user clicked does not flash.
  flash?: number
  onJumpToTrouble?: () => void
}

export default function Sidebar(props: Props) {
  const [filter, setFilter] = createSignal('')
  // For the whole row, because the 8px dot is too small to hover.
  const rowTitle = (n: NamespaceInfo) =>
    healthHint[n.health] + ((n.nonReady ?? 0) > 0 ? ` · ${n.nonReady} not ready` : '')
  const clusterEntry = createMemo(() => props.namespaces.find((n) => n.name === CLUSTER_SCOPE) ?? null)
  // Never sort by health: rows would move under the cursor during a rollout.
  const shown = createMemo(() => {
    // A name pasted from a terminal can have trailing spaces.
    const f = filter().trim().toLowerCase()
    return props.namespaces
      .filter((n) => n.name !== CLUSTER_SCOPE && n.name.toLowerCase().includes(f))
      .slice()
      .sort((a, b) => a.name.localeCompare(b.name))
  })
  // Unknown and Suspended do not count. Otherwise harmless custom resources raise a permanent alarm.
  const troubled = createMemo(
    () => props.namespaces.filter((n) => n.name !== CLUSTER_SCOPE && healthSeverity[n.health] >= healthSeverity.Progressing).length,
  )

  let listRef: HTMLUListElement | undefined
  createEffect(
    () => props.selected,
    (sel) => {
      if (!sel || !listRef) return
      const el = listRef.querySelector('.active') as HTMLElement | null
      el?.scrollIntoView({ block: 'nearest' })
    },
  )
  // Scrolling shows nothing when the row is already in view. Reading offsetWidth restarts the animation
  // when the same row flashes again.
  createEffect(
    () => props.flash,
    () => {
      const el = listRef?.querySelector('.active') as HTMLElement | null
      if (!el) return
      el.scrollIntoView({ block: 'nearest' })
      el.classList.remove('ns-flash')
      void el.offsetWidth
      el.classList.add('ns-flash')
      el.addEventListener('animationend', () => el.classList.remove('ns-flash'), { once: true })
    },
    { defer: true },
  )

  return (
    <nav id="ns-sidebar" class="sidebar" aria-label="Namespaces">
      <div class="sidebar-title">
        Namespaces
        <Show when={props.namespaces.length > 1}>
          <span class="ns-total" title="visible namespaces">
            {props.namespaces.filter((n) => n.name !== CLUSTER_SCOPE).length}
          </span>
        </Show>
        <Show when={troubled() > 0}>
          <Show
            when={props.onJumpToTrouble}
            fallback={<span class="ns-trouble" title={`${troubled()} need attention`}>{troubled() > 99 ? '99+' : troubled()}</span>}
          >
            <button
              class="ns-trouble ns-trouble-btn"
              title={
                troubled() > 1
                  ? `${troubled()} namespaces need attention — click to visit each, worst first`
                  : 'Go to the namespace needing attention'
              }
              aria-label={
                troubled() > 1
                  ? `Step to the next of ${troubled()} namespaces needing attention`
                  : 'Go to the namespace needing attention'
              }
              onClick={() => props.onJumpToTrouble?.()}
            >
              {troubled() > 99 ? '99+' : troubled()}
            </button>
          </Show>
        </Show>
        <span class="sr-only" role="status">
          {troubled() > 0 ? `${troubled()} ${troubled() === 1 ? 'namespace needs' : 'namespaces need'} attention` : ''}
        </span>
      </div>
      <div class="sidebar-filter-field">
        <svg class="topology-search-icon" viewBox="0 0 14 14" width="13" height="13" aria-hidden="true">
          <circle cx="6" cy="6" r="3.5" />
          <line x1="8.6" y1="8.6" x2="12" y2="12" />
        </svg>
        <input
          class="sidebar-filter"
          placeholder="Filter…"
          aria-label="Filter namespaces"
          value={filter()}
          onInput={(e) => setFilter(e.currentTarget.value)}
          onKeyDown={(e) => {
            if (e.key === 'Escape') {
              if (filter()) setFilter('')
              else (e.currentTarget as HTMLInputElement).blur()
            }
            else if (e.key === 'Enter') {
              const first = shown()[0]
              if (first) {
                props.onSelect(first.name)
                ;(e.currentTarget as HTMLInputElement).blur()
              }
            } else if (e.key === 'ArrowDown' || e.key === 'ArrowUp') {
              const list = shown()
              if (list.length === 0) return
              e.preventDefault()
              const dir = e.key === 'ArrowDown' ? 1 : -1
              const cur = list.findIndex((n) => n.name === props.selected)
              const next = cur < 0 ? (dir > 0 ? 0 : list.length - 1) : (cur + dir + list.length) % list.length
              props.onSelect(list[next].name)
            }
          }}
        />
        <Show when={filter()}>
          <button class="topology-search-clear" onClick={() => setFilter('')} title="Clear (Esc)" aria-label="Clear filter">
            ×
          </button>
        </Show>
      </div>
      {/* `loading` is also true during the 15 s health refetch. Without the length check, the list
          flickers on each poll. */}
      <Show when={!props.loading || props.namespaces.length > 0} fallback={<div class="sidebar-loading">loading…</div>}>
        <Show
          when={!props.failed}
          fallback={
            <div class="sidebar-loading">
              Couldn't load namespaces.
              <Show when={props.onRetry}>
                <button class="sidebar-retry" onClick={() => props.onRetry?.()}>
                  retry
                </button>
              </Show>
            </div>
          }
        >
          <ul class="ns-list" ref={listRef}>
            <Show when={clusterEntry()}>
              {(c) => (
                <li>
                  <button
                    class={['ns-cluster', { active: c().name === props.selected }]}
                    aria-current={c().name === props.selected ? 'page' : undefined}
                    onClick={() => props.onSelect(c().name)}
                    title={`Resources outside any namespace — Nodes, PersistentVolumes, ClusterRoles · ${rowTitle(c())}`}
                  >
                    <span class="ns-dot" style={{ background: healthColor(c().health) }} title={healthHint[c().health]} />
                    <svg class="ns-cluster-icon" viewBox="0 0 12 12" width="11" height="11" aria-hidden="true">
                      <rect x="1" y="2.5" width="10" height="7" rx="1" />
                      <line x1="1" y1="6" x2="11" y2="6" />
                      <circle cx="2.8" cy="4.2" r="0.5" fill="currentColor" />
                      <circle cx="2.8" cy="8" r="0.5" fill="currentColor" />
                    </svg>
                    <span class="ns-name ns-name-cluster">[cluster]</span>
                    <Show when={(c().nonReady ?? 0) > 0}>
                      <span
                        class="ns-count"
                        style={{ color: healthTextColor(c().health) }}
                        title={`${c().nonReady} non-ready · ${c().health}`}
                      >
                        {(c().nonReady ?? 0) > 99 ? '99+' : c().nonReady}
                      </span>
                    </Show>
                  </button>
                </li>
              )}
            </Show>
            <For each={shown()}>
              {(ns) => (
                <li>
                  <button
                    class={{ active: ns.name === props.selected }}
                    aria-current={ns.name === props.selected ? 'page' : undefined}
                    onClick={() => props.onSelect(ns.name)}
                    title={rowTitle(ns)}
                  >
                    <span class="ns-dot" style={{ background: healthColor(ns.health) }} title={healthHint[ns.health]} />
                    <span class="ns-name">{ns.name}</span>
                    <Show when={(ns.nonReady ?? 0) > 0}>
                      <span
                        class="ns-count"
                        style={{ color: healthTextColor(ns.health) }}
                        title={`${ns.nonReady} non-ready · ${ns.health}`}
                      >
                        {(ns.nonReady ?? 0) > 99 ? '99+' : ns.nonReady}
                      </span>
                    </Show>
                  </button>
                </li>
              )}
            </For>
            <Show when={shown().length === 0}>
              <li class="ns-empty" role="status">{props.namespaces.length === 0 ? 'No namespaces visible.' : 'no matches'}</li>
            </Show>
          </ul>
        </Show>
      </Show>
    </nav>
  )
}
