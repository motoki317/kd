import { createMemo, Show } from 'solid-js'
import { healthHint, healthTextColor, worstNonHealthy } from '../../health'
import type { CollapseMeta, PositionedNode } from '../../layout'
import { pluralizeKind } from '../../names'
import { nodeMatches } from '../../search'
import type { Health, KNode } from '../../types'

export default function CollapsePill(props: {
  node: PositionedNode
  meta: CollapseMeta
  query: string
  healthFilter?: Health | null
  activeKinds: ReadonlySet<string> | null
  onToggle: () => void
}) {
  const kindOk = (kind: string) => !props.activeKinds || props.activeKinds.has(kind)
  // Only a search or the health filter counts. A selection also lights related nodes, but a hidden one
  // is not a search match.
  const matchCount = createMemo(() => {
    const q = props.query.trim()
    if (!q && !props.healthFilter) return 0
    const hit = (n: KNode): boolean =>
      kindOk(n.kind) && (!q || nodeMatches(n, q)) && (!props.healthFilter || n.health === props.healthFilter)
    return props.meta.hidden.filter(hit).length
  })
  // An unfiltered view must also show that a fold hides an unhealthy resource.
  const hiddenTrouble = createMemo(() => {
    const worst = worstNonHealthy(props.meta.hidden.map((n) => n.health))
    if (!worst) return null
    return { count: props.meta.hidden.filter((n) => n.health !== 'Healthy').length, worst }
  })
  // An expanded pill does not fade for a search, because its members fade as cards.
  const faded = () =>
    !kindOk(props.meta.groupKind) ||
    (!props.meta.expanded && !!(props.query.trim() || props.healthFilter) && matchCount() === 0)

  return (
    <g
      class={['collapse-pill', {
        faded: faded(),
        expanded: props.meta.expanded,
      }]}
      style={{ transform: `translate(${props.node.x - props.node.width / 2}px, ${props.node.y - props.node.height / 2}px)` }}
      // Search skips pills, so this button is the only keyboard path to a folded resource.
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
      aria-expanded={`${props.meta.expanded}`}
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
