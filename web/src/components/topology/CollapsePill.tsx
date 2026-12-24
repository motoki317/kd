import { createMemo, Show } from 'solid-js'
import { healthHint, healthTextColor, worstNonHealthy } from '../../health'
import type { CollapseMeta, PositionedNode } from '../../layout'
import { pluralizeKind } from '../../names'
import { nodeMatches } from '../../search'
import type { Health, KNode } from '../../types'

// Two-way collapse pill: a ghost card that folds/unfolds the extra same-kind resources. Collapsed it
// reads "+ show N more" and expands the cluster; expanded it reads "− show N fewer" and refolds it (one
// affordance, both directions — "older" is deliberately not surfaced).
export default function CollapsePill(props: {
  node: PositionedNode
  meta: CollapseMeta
  query: string
  healthFilter?: Health | null
  activeKinds: ReadonlySet<string> | null
  onToggle: () => void
}) {
  const kindOk = (kind: string) => !props.activeKinds || props.activeKinds.has(kind)
  // A collapsed pill counts how many of its hidden nodes the operator is currently searching/filtering
  // for, so the badge ("● N match") signals a fold is hiding a result without revealing it (FR-006/D7).
  // Only an EXPLICIT query counts — a live search or the health legend filter. Selection is navigation,
  // not a query: selecting a resource lights its whole related subtree (related()), and a fold inside
  // that subtree would otherwise report every hidden sibling as a "match" even with an empty search box
  // — which reads as a phantom search hit. So the badge stays away unless the operator actually typed a
  // search or picked a health filter.
  const matchCount = createMemo(() => {
    const q = props.query.trim()
    const hit = (n: KNode): boolean => {
      if (q) return kindOk(n.kind) && nodeMatches(n, q)
      if (props.healthFilter) return n.health === props.healthFilter
      return false
    }
    return props.meta.hidden.filter(hit).length
  })
  // A collapsed fold can hide a non-healthy resource — e.g. the one Degraded Service the "needs
  // attention" jump drops the operator into a namespace to find. The match badge only fires when a
  // search or health-filter is already active, so a fresh, unfiltered view reads as all-green and the
  // problem stays invisible behind a neutral "+ show N more" pill. Surface the worst health the fold
  // hides, health-coloured, so a troubled fold looks different from a benign one (Contrast + explicit
  // over implicit). Returns null when every hidden node is Healthy.
  const hiddenTrouble = createMemo(() => {
    const worst = worstNonHealthy(props.meta.hidden.map((n) => n.health))
    if (!worst) return null
    return { count: props.meta.hidden.filter((n) => n.health !== 'Healthy').length, worst }
  })
  // Whether a collapse pill should dim. A kind filter fades a pill of an unselected kind (composing
  // like individual cards do). Additionally, while triaging by an explicit query (search or the health
  // legend), a COLLAPSED pill that hides zero matches is noise — fade it so the eye lands on the badged
  // pills that actually hold results (Contrast), exactly as non-matching cards fade. An expanded pill's
  // members are shown as real cards that fade individually, so the refold control is left alone.
  const faded = () =>
    !kindOk(props.meta.groupKind) ||
    (!props.meta.expanded && !!(props.query.trim() || props.healthFilter) && matchCount() === 0)

  return (
    <g
      class="collapse-pill"
      classList={{
        faded: faded(),
        expanded: props.meta.expanded,
      }}
      style={{ transform: `translate(${props.node.x - props.node.width / 2}px, ${props.node.y - props.node.height / 2}px)` }}
      // A real, keyboard-operable button: it's the ONLY way to reveal a folded cluster
      // (pills are excluded from search-nav, so unlike a graph node there's no
      // alternative keyboard path to the expand action). role+tabindex+aria-label give a
      // screen reader a named control; Enter/Space activate it like a native button. A
      // bare <g><title> left it mouse-only and unnamed.
      role="button"
      tabindex="0"
      aria-label={
        props.meta.expanded
          ? `Show ${props.meta.hidden.length} fewer ${pluralizeKind(props.meta.groupKind, props.meta.hidden.length)}`
          : `Show ${props.meta.hidden.length} more ${pluralizeKind(props.meta.groupKind, props.meta.hidden.length)}${
              hiddenTrouble()
                ? `, ${hiddenTrouble()!.count} ${hiddenTrouble()!.count === 1 ? 'needs' : 'need'} attention`
                : ''
            }`
      }
      aria-expanded={props.meta.expanded}
      onClick={() => props.onToggle()}
      onKeyDown={(e) => {
        if (e.key === 'Enter' || e.key === ' ') {
          e.preventDefault()
          props.onToggle()
        }
      }}
    >
      <title>
        {props.meta.expanded
          ? `Show ${props.meta.hidden.length} fewer ${pluralizeKind(props.meta.groupKind, props.meta.hidden.length)}`
          : `Show ${props.meta.hidden.length} more ${pluralizeKind(props.meta.groupKind, props.meta.hidden.length)}`}
      </title>
      <path class="collapse-pill-bg" d={`M0 0 H${props.node.width - 10} L${props.node.width} 10 V${props.node.height} H0 Z`} />
      <Show
        when={!props.meta.expanded}
        fallback={
          <text class="collapse-pill-label" x={props.node.width / 2} y="35" text-anchor="middle">
            − show {props.meta.hidden.length} fewer
          </text>
        }
      >
        <text
          class="collapse-pill-label"
          x={props.node.width / 2}
          y={matchCount() > 0 || hiddenTrouble() ? 24 : 35}
          text-anchor="middle"
        >
          + show {props.meta.hidden.length} more
        </text>
        {/* One badge slot: a search/health-filter hit ("● N match", accent) takes
            precedence; otherwise, if the fold hides non-healthy resources, surface the
            worst with a health-coloured "● N <worst>" so the trouble is visible even
            with no filter active (the no-filter case the match badge never covered). */}
        <Show
          when={matchCount() > 0}
          fallback={
            <Show when={hiddenTrouble()}>
              {(t) => (
                <text
                  class="collapse-pill-trouble"
                  x={props.node.width / 2}
                  y="46"
                  text-anchor="middle"
                  style={{ fill: healthTextColor(t().worst) }}
                >
                  <title>
                    {t().count} hidden {t().count === 1 ? 'resource needs' : 'resources need'} attention — {healthHint[t().worst]}
                  </title>
                  ● {t().count} {t().worst.toLowerCase()}
                </text>
              )}
            </Show>
          }
        >
          <text class="collapse-pill-match" x={props.node.width / 2} y="46" text-anchor="middle">
            ● {matchCount()} match
          </text>
        </Show>
      </Show>
    </g>
  )
}
