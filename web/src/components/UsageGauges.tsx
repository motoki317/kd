import { For, Show, type Element } from 'solid-js'
import { formatPair, formatQuantity } from '../capacityLayout'
import type { ResGroupModel } from '../resourceBars'
import type { SegBounds } from '../usageAggregate'

export interface UsageSegment extends SegBounds {
  // Two Pods can share the short `name`, so the filter uses this.
  id: string
  name: string
  color: string
  cpuMilli: number
  memBytes: number
  // Usage that no container accounts for yet. It has no bounds to subtract, so it cannot be hidden.
  synthetic?: boolean
}

// No green, red, or amber, because those colors mean status.
const SEGMENT_PALETTE = ['var(--accent)', '#9a6cf0', '#18a999', '#d6609a', '#7a8699', '#2aa3c8']

export function paletteColor(i: number): string {
  return SEGMENT_PALETTE[i % SEGMENT_PALETTE.length]
}

const pct = (f: number) => `${Math.min(100, f * 100)}%`
export default function UsageGauges(props: {
  groups: ResGroupModel[]
  caption?: string
  segments?: UsageSegment[]
  legend?: boolean
  segmentsLabel?: string
  controls?: Element
  // The caller also subtracts these from `groups`, so that the bounds shrink with the fill.
  hidden?: Set<string>
  onToggleSegment?: (id: string) => void
}) {
  const split = () => (props.segments?.length ?? 0) > 1
  const shown = () => (props.segments ?? []).filter((s) => !props.hidden?.has(s.id))
  const segsFor = (res: 'cpu' | 'memory') =>
    shown()
      .map((s) => ({ name: s.name, color: s.color, value: res === 'cpu' ? s.cpuMilli : s.memBytes }))
      .filter((s) => s.value > 0)
  return (
    <Show when={props.groups.length > 0}>
      <div class="pod-metrics" role="group" aria-label="Resource usage against limits and requests">
        <For each={props.groups}>
          {(g) => (
            <div class="metric-group">
              <div class="metric-group-label">{g.label}</div>
              <For each={g.bars}>
                {(b) => {
                  const pair = formatPair(b.usage, b.ceil, g.res, g.unitRef)
                  const ref = b.unconstrained ? 'unset' : `${pair.cap} ${b.label.toLowerCase()}`
                  const ratio = b.usage != null && b.ceil ? b.usage / b.ceil : 0
                  const extentFrac = Math.max(b.fillFrac, b.boundFrac ?? 0)
                  return (
                    <div class="metric-row">
                      <span class="metric-sublabel">{b.label}</span>
                      <div class={['metric-bar', { unconstrained: b.unconstrained }]} title={b.unconstrained ? `${pair.value} used · ungauged` : `${pair.value} used · ${ref}${b.over ? ` · ${ratio.toFixed(1)}× over` : ''}`}>
                        <Show when={!b.unconstrained}>
                          <div class="metric-track" style={{ width: pct(extentFrac) }} />
                          <Show when={b.usage != null}>
                            <Show
                              when={split() && segsFor(g.res).length > 0}
                              fallback={<div class={['metric-fill', { over: b.over }]} style={{ width: pct(b.fillFrac) }} />}
                            >
                              {/* The hover titles of the segments do not reach a screen reader. */}
                              <div
                                class={['metric-fill metric-fill-stack', { over: b.over }]}
                                style={{ width: pct(b.fillFrac) }}
                                role="img"
                                aria-label={`${props.segmentsLabel ?? 'per container'}: ${segsFor(g.res)
                                  .map((s) => `${s.name} ${formatQuantity(s.value, g.res)}`)
                                  .join(', ')}`}
                              >
                                <For each={segsFor(g.res)}>
                                  {(s) => (
                                    <div
                                      class="metric-seg"
                                      style={{ 'flex-grow': String(s.value), background: s.color }}
                                      title={`${s.name} · ${formatQuantity(s.value, g.res)}`}
                                    />
                                  )}
                                </For>
                              </div>
                            </Show>
                            <Show when={b.over && b.boundFrac != null}>
                              <div class="metric-burst" style={{ left: pct(b.boundFrac!), width: `${Math.min(100, b.fillFrac * 100) - b.boundFrac! * 100}%` }} />
                            </Show>
                          </Show>
                        </Show>
                      </div>
                      <span class="metric-val">
                        <b>{pair.value}</b>
                        <span class="metric-ref"> / {b.unconstrained ? 'unset' : pair.cap}</span>
                      </span>
                    </div>
                  )
                }}
              </For>
            </div>
          )}
        </For>
        <Show when={props.legend && split()}>
          <div class="metric-legend">
            <For each={props.segments}>
              {(s) => {
                const off = () => props.hidden?.has(s.id) ?? false
                const toggle = () => !!props.onToggleSegment && !s.synthetic
                const label = () => (
                  <>
                    <span class="container-swatch" style={{ background: s.color }} />
                    {s.name}
                  </>
                )
                return (
                  <Show when={toggle()} fallback={<span class="metric-legend-item">{label()}</span>}>
                    <button
                      class={['metric-legend-item legend-toggle', { 'legend-off': off() }]}
                      onClick={() => props.onToggleSegment!(s.id)}
                      aria-pressed={`${!off()}`}
                      title={`${off() ? 'Show' : 'Hide'} ${s.id} — the gauge regauges against the rest`}
                    >
                      {label()}
                    </button>
                  </Show>
                )
              }}
            </For>
          </div>
        </Show>
        <Show when={props.caption || props.controls}>
          <div class="metric-caption-row">
            <Show when={props.caption}>
              <div class="metric-caption">{props.caption}</div>
            </Show>
            {props.controls}
          </div>
        </Show>
      </div>
    </Show>
  )
}
