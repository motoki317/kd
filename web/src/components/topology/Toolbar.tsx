import { createMemo, createSignal, For, Show } from 'solid-js'
import type { CapResource } from '../../resource'
import { healthColor } from '../../health'
import { kindIcon } from '../../icons'
import { kindShortLabel } from '../../names'
import { readRawPref, writePref } from '../../prefs'
import { nextRovingIndex } from '../../rovingFocus'
import { type ScrollEdges } from '../../scrollEdges'
import { DEFAULT_RELS, type RelCategoryDef } from '../../relationships'
import type { GroupBy, Health, KNode, RelCategory } from '../../types'

export const GROUP_OPTIONS: { id: GroupBy; label: string; hint: string }[] = [
  { id: 'relationship', label: 'Relationship', hint: 'Lay resources out along the relationships you enable' },
  { id: 'nodes', label: 'Nodes', hint: 'Group pods into the node they run on' },
  { id: 'kind', label: 'Kind', hint: 'Group every resource into per-kind boxes' },
]

interface Props {
  toolbarRef: (el: HTMLDivElement) => void
  searchRef?: (el: HTMLInputElement) => void
  query: () => string
  setQuery: (q: string) => void
  matches: () => Set<string> | null
  matchOrdered: () => KNode[]
  matchPos: () => number
  frameMatches: () => void
  activeKinds: () => Set<string> | null
  capResource: () => CapResource
  setCapResource: (r: CapResource) => void
  relChips: () => (RelCategoryDef & { count: number })[]
  shownHealth: () => Health[]
  healthStats: () => Record<Health, number>
  isRelGrouping: () => boolean
  orphanIds: () => ReadonlySet<string>
  kindChips: () => { kind: string; count: number; worst: Health | null }[]
  kindsEdges: () => ScrollEdges
  kindsRowRef: (el: HTMLDivElement) => void
  updateKindsEdges: () => void
  selectedId: string | null
  onSelect: (id: string) => void
  healthFilter?: Health | null
  onHealthFilter?: (h: Health | null) => void
  onClearFilters?: () => void
  groupBy?: GroupBy
  onGroupBy?: (g: GroupBy) => void
  relFilter?: ReadonlySet<RelCategory>
  onRelFilter?: (c: RelCategory, solo?: boolean) => void
  showOrphaned?: boolean
  onShowOrphaned?: (v: boolean) => void
  onKindFilter?: (k: string, solo?: boolean) => void
}

export default function Toolbar(props: Props) {
  // These props are functions that never change, so destructuring them keeps the reactivity.
  const {
    query,
    setQuery,
    matches,
    matchOrdered,
    matchPos,
    frameMatches,
    activeKinds,
    capResource,
    setCapResource,
    relChips,
    shownHealth,
    healthStats,
    isRelGrouping,
    orphanIds,
    kindChips,
    kindsEdges,
    updateKindsEdges,
  } = props

  const groupSegRefs: Partial<Record<GroupBy, HTMLButtonElement>> = {}
  const capResRefs: Partial<Record<CapResource, HTMLButtonElement>> = {}
  const onToolbarKey = (e: KeyboardEvent) => {
    const chips = [...(e.currentTarget as HTMLElement).querySelectorAll<HTMLButtonElement>('button')]
    const next = nextRovingIndex(e.key, chips.indexOf(document.activeElement as HTMLButtonElement), chips.length)
    if (next === null) return
    e.preventDefault()
    chips[next].focus()
  }

  // An active category always shows, so that every drawn edge has a visible chip.
  const [relsExpanded, setRelsExpanded] = createSignal(readRawPref('kd:relsExpanded') === '1')
  const toggleRelsExpanded = () =>
    setRelsExpanded((v) => {
      writePref('kd:relsExpanded', v ? '0' : '1')
      return !v
    })
  const relActive = (id: RelCategory) => props.relFilter?.has(id) ?? false
  const visibleRelChips = createMemo(() =>
    relChips().filter((c) => !c.secondary || relActive(c.id) || relsExpanded()),
  )
  const foldableRelCount = createMemo(() => relChips().filter((c) => c.secondary && !relActive(c.id)).length)

  const [filtersOpen, setFiltersOpen] = createSignal(readRawPref('kd:filtersOpen') === '1')
  const toggleFilters = () =>
    setFiltersOpen((v) => {
      writePref('kd:filtersOpen', v ? '0' : '1')
      return !v
    })
  const hasFoldableFacets = createMemo(
    () =>
      (props.groupBy === 'relationship' && relChips().length > 0 && !!props.onRelFilter) ||
      (kindChips().length > 1 && !!props.onKindFilter) ||
      (isRelGrouping() && !!props.onShowOrphaned),
  )
  // Chips that differ from the default, so that the closed button shows a change that it hides.
  const changedFilters = createMemo(() => {
    const defaults = DEFAULT_RELS()
    const rels = props.groupBy === 'relationship' ? relChips().filter((c) => relActive(c.id) !== defaults.has(c.id)).length : 0
    return rels + (activeKinds()?.size ?? 0)
  })

  return (
    <div class="topology-toolbar" ref={props.toolbarRef}>
      <div class="toolbar-row topology-search">
        <div class="topology-search-field">
          <svg class="topology-search-icon" viewBox="0 0 14 14" width="14" height="14" aria-hidden="true">
            <circle cx="6" cy="6" r="3.5" />
            <line x1="8.6" y1="8.6" x2="12" y2="12" />
          </svg>
          <input
            // Not ref={props.searchRef}: if the prop is missing, Solid assigns the element to the
            // getter-only prop, which throws.
            ref={(el) => props.searchRef?.(el)}
            placeholder="Search resources…  ( / )"
            aria-label="Search resources in current view"
            title="Search by name, kind, status, IP, image, or label. Enter steps through matches; po/web finds one kind."
            value={query()}
            onInput={(e) => setQuery(e.currentTarget.value)}
            onKeyDown={(e) => {
              if (e.key === 'Escape') {
                if (query()) setQuery('')
                else (e.currentTarget as HTMLInputElement).blur()
              }
              else if (e.key === 'Enter') {
                const ordered = matchOrdered()
                if (ordered.length === 0) return
                const cur = ordered.findIndex((n) => n.id === props.selectedId)
                const dir = e.shiftKey ? -1 : 1
                const next = cur < 0
                  ? (dir > 0 ? 0 : ordered.length - 1)
                  : (cur + dir + ordered.length) % ordered.length
                props.onSelect(ordered[next].id)
              }
            }}
          />
          <Show when={query()}>
            <button class="topology-search-clear" onClick={() => setQuery('')} title="Clear (Esc)" aria-label="Clear search">
              ×
            </button>
          </Show>
        </div>
        <Show when={matches()}>
          <button
            type="button"
            class={['topology-matches', { none: matches()!.size === 0 }]}
            disabled={matches()!.size === 0}
            onClick={frameMatches}
            title={
              matchPos() > 0
                ? `Match ${matchPos()} of ${matches()!.size} — click to frame all`
                : matches()!.size === 0
                  ? 'Nothing matches this search'
                  : `Click to frame the ${matches()!.size} match${matches()!.size === 1 ? '' : 'es'}`
            }
          >
            <Show
              when={matches()!.size === 0}
              fallback={matchPos() > 0
                ? `${matchPos()} of ${matches()!.size}`
                : `${matches()!.size} match${matches()!.size === 1 ? '' : 'es'}`}
            >
              no matches
            </Show>
          </button>
        </Show>
        <Show when={(matches() || props.healthFilter || activeKinds()) && props.onClearFilters}>
          <button class="topology-clear" onClick={() => props.onClearFilters?.()} title="Clear all filters (Esc)">
            clear
          </button>
        </Show>
        <Show when={props.onGroupBy}>
          <div class="toolbar-facet">
            <div
              class="group-seg"
              role="radiogroup"
              aria-label="Group resources by"
              onKeyDown={(e) => {
                const ids = GROUP_OPTIONS.map((g) => g.id)
                const i = nextRovingIndex(e.key, ids.indexOf(props.groupBy ?? 'relationship'), ids.length)
                if (i === null) return
                e.preventDefault()
                props.onGroupBy?.(ids[i])
                groupSegRefs[ids[i]]?.focus()
              }}
            >
              <For each={GROUP_OPTIONS}>
                {(g) => (
                  <button
                    ref={(el) => (groupSegRefs[g.id] = el)}
                    role="radio"
                    aria-checked={`${(props.groupBy ?? 'relationship') === g.id}`}
                    tabindex={(props.groupBy ?? 'relationship') === g.id ? 0 : -1}
                    class={{ active: (props.groupBy ?? 'relationship') === g.id }}
                    onClick={() => props.onGroupBy?.(g.id)}
                    title={g.hint}
                  >
                    {g.label}
                  </button>
                )}
              </For>
            </div>
          </div>
        </Show>
        <Show when={props.groupBy === 'nodes'}>
          <div class="toolbar-facet">
            <div
              class="group-seg"
              role="radiogroup"
              aria-label="Size bars by resource"
              onKeyDown={(e) => {
                const ids: CapResource[] = ['cpu', 'memory']
                const i = nextRovingIndex(e.key, ids.indexOf(capResource()), ids.length)
                if (i === null) return
                e.preventDefault()
                setCapResource(ids[i])
                capResRefs[ids[i]]?.focus()
              }}
            >
              <For each={[{ id: 'cpu', label: 'CPU' }, { id: 'memory', label: 'Memory' }] as const}>
                {(r) => (
                  <button
                    ref={(el) => (capResRefs[r.id] = el)}
                    role="radio"
                    aria-checked={`${capResource() === r.id}`}
                    tabindex={capResource() === r.id ? 0 : -1}
                    class={{ active: capResource() === r.id }}
                    onClick={() => setCapResource(r.id)}
                    title={`Size the bars by ${r.label}`}
                  >
                    {r.label}
                  </button>
                )}
              </For>
            </div>
          </div>
        </Show>
        <Show when={shownHealth().length > 0 && props.onHealthFilter}>
          <div class="toolbar-facet">
            <div class="topology-health-pills" role="toolbar" aria-label="Health filter" onKeyDown={onToolbarKey}>
              <For each={shownHealth()}>
                {(h, i) => (
                  <button
                    tabindex={i() === 0 ? 0 : -1}
                    aria-pressed={`${props.healthFilter === h}`}
                    class={['legend-item', { active: props.healthFilter === h }]}
                    style={
                      props.healthFilter === h
                        ? {
                            'border-color': healthColor(h),
                            background: `color-mix(in srgb, ${healthColor(h)} 14%, transparent)`,
                            color: 'var(--text)',
                          }
                        : undefined
                    }
                    onClick={() => props.onHealthFilter?.(props.healthFilter === h ? null : h)}
                    title={`Spotlight ${h} resources`}
                  >
                    <span class="dot" style={{ background: healthColor(h) }} />
                    {h}
                    <span class="legend-count">{healthStats()[h]}</span>
                  </button>
                )}
              </For>
            </div>
          </div>
        </Show>
        <Show when={hasFoldableFacets()}>
          <button
            class="toolbar-filters-btn"
            aria-expanded={`${filtersOpen()}`}
            onClick={toggleFilters}
            title={filtersOpen() ? 'Hide the relationship and kind filters' : 'Filter by relationship or kind'}
          >
            Filters
            <Show when={!filtersOpen() && changedFilters() > 0}>
              <span class="toolbar-filters-count">{changedFilters()}</span>
            </Show>
            <svg viewBox="0 0 10 6" width="9" height="6" aria-hidden="true" style={{ transform: filtersOpen() ? 'rotate(180deg)' : undefined }}>
              <path d="M 1 1 L 5 5 L 9 1" fill="none" stroke="currentColor" stroke-width="1.5" />
            </svg>
          </button>
        </Show>
      </div>
      <Show when={filtersOpen() && ((props.groupBy === 'relationship' && relChips().length > 0 && props.onRelFilter) || (isRelGrouping() && props.onShowOrphaned))}>
        <div class="toolbar-row">
          <Show when={props.groupBy === 'relationship' && relChips().length > 0 && props.onRelFilter}>
            <div class="toolbar-facet">
              <span class="toolbar-label">Relationships</span>
              <div class="topology-rels" role="toolbar" aria-label="Relationship filter" onKeyDown={onToolbarKey}>
                <For each={visibleRelChips()}>
                  {(c, i) => (
                    <button
                      tabindex={i() === 0 ? 0 : -1}
                      class={['rel-chip', { active: props.relFilter?.has(c.id) ?? false }]}
                      aria-pressed={`${props.relFilter?.has(c.id) ?? false}`}
                      onClick={(e) => props.onRelFilter?.(c.id, e.shiftKey)}
                      title={`${c.hint} · Shift+click to show only this`}
                    >
                      {c.label}
                      <span class="rel-chip-count">{c.count}</span>
                    </button>
                  )}
                </For>
                <Show when={foldableRelCount() > 0 || relsExpanded()}>
                  <button
                    class="rel-chip rel-more"
                    tabindex={-1}
                    aria-expanded={`${relsExpanded()}`}
                    onClick={toggleRelsExpanded}
                    title={relsExpanded() ? 'Show fewer relationship types' : 'Show RBAC, Disruption, Monitoring'}
                  >
                    {relsExpanded() ? 'less' : `+${foldableRelCount()} more`}
                  </button>
                </Show>
              </div>
            </div>
          </Show>
          <Show when={isRelGrouping() && props.onShowOrphaned}>
            <div class="toolbar-facet">
              <label
                class="toolbar-checkbox"
                title="Also show resources with no connection in this view"
              >
                <input
                  type="checkbox"
                  checked={!!props.showOrphaned}
                  onChange={(e) => props.onShowOrphaned?.(e.currentTarget.checked)}
                />
                Show orphaned
                <Show when={orphanIds().size > 0}>
                  <span class="toolbar-checkbox-count">{orphanIds().size}</span>
                </Show>
              </label>
            </div>
          </Show>
        </div>
      </Show>
      <Show when={filtersOpen() && kindChips().length > 1 && props.onKindFilter}>
        <div class="toolbar-row">
          <div class="toolbar-facet toolbar-facet-grow">
            <span class="toolbar-label">Kinds</span>
            <div
              class={['topology-kinds', { 'scroll-l': kindsEdges().l, 'scroll-r': kindsEdges().r }]}
              ref={props.kindsRowRef}
              onScroll={updateKindsEdges}
              role="toolbar"
              aria-label="Kind filter"
              onKeyDown={onToolbarKey}
            >
              <For each={kindChips()}>
                {(c, i) => (
                  <button
                    tabindex={i() === 0 ? 0 : -1}
                    class={['kind-chip', { active: activeKinds()?.has(c.kind) ?? false, 'kind-pod': c.kind === 'Pod', troubled: c.worst != null }]}
                    onClick={(e) => props.onKindFilter?.(c.kind, e.shiftKey)}
                    title={
                      c.worst
                        ? `${c.kind} · Shift+click to show only this — some are ${c.worst}`
                        : `${c.kind} · Shift+click to show only this`
                    }
                    // The visible text is only an abbreviation with a count ("SA42").
                    aria-label={`${c.kind}, ${c.count}${c.worst ? `, some ${c.worst}` : ''}`}
                    aria-pressed={`${activeKinds()?.has(c.kind) ?? false}`}
                  >
                    <svg class="kind-chip-icon" viewBox="0 0 14 14" width="11" height="11" aria-hidden="true">
                      {kindIcon(c.kind)}
                    </svg>
                    <span class="kind-chip-label">{kindShortLabel(c.kind)}</span>
                    {/* The chips keep their order by count, so a dot marks the kinds with trouble. */}
                    <Show when={c.worst}>
                      <span class="kind-chip-dot" style={{ background: healthColor(c.worst!) }} aria-hidden="true" />
                    </Show>
                    <span class="kind-chip-count">{c.count}</span>
                  </button>
                )}
              </For>
            </div>
          </div>
        </div>
      </Show>
    </div>
  )
}
