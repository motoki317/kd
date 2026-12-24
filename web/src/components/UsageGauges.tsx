import { For, Show, type Element } from 'solid-js'
import { formatPair, formatQuantity } from '../capacityLayout'
import type { ResGroupModel } from '../resourceBars'
import type { SegBounds } from '../usageAggregate'

// UsageSegment is one named share of a usage fill — the workload rollup stacks one coloured segment
// per pod (or per container name) so "who is using it" reads visually fleet-wide. It carries the
// segment's own request/limit bound (SegBounds): when the gauge is filterable, hiding the segment
// subtracts these from the gauge's TOTAL bound — never sums the shown, so an unmetered-but-bounded
// container the breakdown can't see still counts. The bound is absent on the synthetic rest.
export interface UsageSegment extends SegBounds {
  // Identity for the filter; `name` is a display form that two pods can share ("…-0").
  id: string
  name: string
  color: string
  cpuMilli: number
  memBytes: number
  // The synthetic rest segment (unattributed usage) — drawn in the stack/legend but not toggleable
  // (it has no bound to subtract and isn't a real container).
  synthetic?: boolean
}

// SEGMENT_PALETTE colours the stacked segments (the rollup has no cards, so position-keyed colours +
// a legend stand in). First slot is the accent so a stack's lead segment matches the single-fill
// colour; the rest are mid-tone hues picked to stay clear of the health vocabulary (no
// green/red/amber — a segment colour must never read as a status) and legible on both themes.
const SEGMENT_PALETTE = ['var(--accent)', '#9a6cf0', '#18a999', '#d6609a', '#7a8699', '#2aa3c8']

// paletteColor cycles the palette — segment builders key it by position.
export function paletteColor(i: number): string {
  return SEGMENT_PALETTE[i % SEGMENT_PALETTE.length]
}

// UsageGauges renders the CPU + memory resource bars: per resource, one bar per bound (a container's
// Lim + Req, a Node's Cap + Alloc, a workload's summed Lim + Req). Every bar in a group shares ONE
// linear scale (like the Nodes capacity view), so the fill — LIVE USAGE — draws the SAME length on
// both bars, and each bar's TRACK LENGTH encodes its bound: the bar ENDS at its ceiling (a 256Mi
// limit bar is visibly shorter than a 281Mi request bar), not a tick on a fixed-width track. Usage
// past a bound EXTENDS the track past that ceiling with the overshoot hatched — the Nodes-view "over
// its request/limit" idiom. Built by drawerResourceBars. With `segments` (the workload rollup), the
// fill is a stack of per-container colours; the stack's total width is identical to the plain fill,
// since the breakdown sums to the total by construction.
const pct = (f: number) => `${Math.min(100, f * 100)}%`
export default function UsageGauges(props: {
  groups: ResGroupModel[]
  caption?: string
  segments?: UsageSegment[]
  legend?: boolean
  // What one segment IS ("per pod" / "per container") — the screen-reader prefix for the stack.
  // Defaults to the container split, the original (and pod-gauge-era) meaning.
  segmentsLabel?: string
  // Extra gauge-scoped controls (the workload rollup's group-by toggle), rendered on the caption row
  // so the control sits next to the text describing what it regroups (Proximity).
  controls?: Element
  // The set of segment ids currently hidden by the operator (legend toggle). Hidden segments drop
  // out of the fill stack here; the parent recomputes `groups` so the ceiling drops in lockstep.
  hidden?: Set<string>
  // When set, legend items become toggle buttons that hide/show their segment.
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
              {/* The resource heading groups its bars (Proximity); the per-bar Lim/Req (or Cap/Alloc)
                  label names which bound each tick marks. */}
              <div class="metric-group-label">{g.label}</div>
              <For each={g.bars}>
                {(b) => {
                  const pair = formatPair(b.usage, b.ceil, g.res, g.unitRef)
                  const ref = b.unconstrained ? 'unset' : `${pair.cap} ${b.label.toLowerCase()}`
                  const ratio = b.usage != null && b.ceil ? b.usage / b.ceil : 0
                  // The visible track ends AT the bound (its ceiling), or past it — at the usage — when
                  // usage overshoots. So a smaller bound draws a shorter bar (Req shorter than Lim) and a
                  // burst grows the bar past its ceiling, like a Nodes-view bullet.
                  const extentFrac = Math.max(b.fillFrac, b.boundFrac ?? 0)
                  return (
                    <div class="metric-row">
                      <span class="metric-sublabel">{b.label}</span>
                      {/* An unconstrained bar (no bound) shows a dashed empty track — never a fake-full bar. */}
                      <div class={['metric-bar', { unconstrained: b.unconstrained }]} title={b.unconstrained ? `${pair.value} used · ungauged` : `${pair.value} used · ${ref}${b.over ? ` · ${ratio.toFixed(1)}× over` : ''}`}>
                        <Show when={!b.unconstrained}>
                          {/* Track length = the bound: the bar's right edge IS its ceiling (or the usage
                              when it bursts past). The relative bound lengths read directly off the bars. */}
                          <div class="metric-track" style={{ width: pct(extentFrac) }} />
                          {/* Usage fill on the shared scale (same length across this group's bars).
                              The workload rollup stacks one coloured segment per container (each
                              proportional to its share; hover names it) — same total width as the
                              plain fill, so the bound-vs-usage read is unchanged. */}
                          <Show when={b.usage != null}>
                            <Show
                              when={split() && segsFor(g.res).length > 0}
                              fallback={<div class={['metric-fill', { over: b.over }]} style={{ width: pct(b.fillFrac) }} />}
                            >
                              {/* role=img + aria-label: the shares are otherwise hover-only (segment
                                  titles on plain divs) — one label per stack keeps them readable
                                  to a screen reader without N virtual-cursor stops. */}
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
                            {/* Overshoot: hatch the portion of the fill beyond the ceiling (where the track
                                grew past the bound). */}
                            <Show when={b.over && b.boundFrac != null}>
                              <div class="metric-burst" style={{ left: pct(b.boundFrac!), width: `${Math.min(100, b.fillFrac * 100) - b.boundFrac! * 100}%` }} />
                            </Show>
                          </Show>
                        </Show>
                      </div>
                      {/* Bare "value / bound" — the row's sublabel already names the bound, so a "req"
                          suffix would print it twice; matches the capacity view's bare pairs. The
                          worded form stays on the bar's hover title. */}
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
        {/* Legend naming each segment colour — for gauges with no container cards below (the
            workload rollup), where the colours would otherwise be hover-only (explicit over
            implicit). */}
        <Show when={props.legend && split()}>
          <div class="metric-legend">
            <For each={props.segments}>
              {(s) => {
                const off = () => props.hidden?.has(s.id) ?? false
                // Toggleable only for real segments — the synthetic "not yet attributed" rest has no
                // bound to drop, so hiding it would shrink the fill without moving the ceiling.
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
        {/* For a rolled-up workload gauge: name what the bars sum so the operator doesn't read a
            Deployment's "3 cores" as one pod's (explicit over implicit), with any gauge-scoped
            controls on the same row. */}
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
