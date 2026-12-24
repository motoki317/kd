import { createMemo, createSignal, For, Show } from 'solid-js'
import { healthHint, healthTextColor } from '../health'
import { kindIcon } from '../icons'
import { shortNodeName } from '../names'
import { readRawPref, writePref } from '../prefs'
import { drawerResourceBars } from '../resourceBars'
import { relativeAge } from '../time'
import { useNow } from '../clock'
import type { KNode, Resources, ResourceUsage } from '../types'
import type { SegBounds, WorkloadUsage } from '../usageAggregate'
import ContainerCards from './ContainerCards'
import CopyButton from './CopyButton'
import ImageRef from './ImageRef'
import KindFacts from './KindFacts'
import UsageGauges, { paletteColor, type UsageSegment } from './UsageGauges'

interface Props {
  node: KNode
  // A Pod's Node is not in the namespace graph, so this switches to the Nodes view.
  onGoToNode?: (host: string) => void
  usage?: ResourceUsage
  workloadUsage?: WorkloadUsage
  // Sets the bar scale of a Pod without a limit or request.
  hostCapacity?: Resources
}

// The canvas uses the same short form: "web-6c9f-7j2ql" becomes "…-7j2ql".
function podShareName(pod: string, workload: string): string {
  return pod.startsWith(workload + '-') ? '…-' + pod.slice(pod.lastIndexOf('-') + 1) : pod
}

// The server omits the breakdown of a single container. A breakdown can miss some usage, so a gap
// above 2% becomes its own segment instead of stretching the others.
function containerSegments(u: ResourceUsage | undefined, bounds?: (name: string) => SegBounds | undefined): UsageSegment[] {
  const breakdown = u?.containers
  if (!u || !breakdown || breakdown.length < 2) return []
  const segs: UsageSegment[] = breakdown.map((c, i) => ({
    id: c.name,
    name: c.name,
    color: paletteColor(i),
    cpuMilli: c.cpuMilli ?? 0,
    memBytes: c.memBytes ?? 0,
    ...bounds?.(c.name),
  }))
  const cpuRest = (u.cpuMilli ?? 0) - segs.reduce((s, x) => s + x.cpuMilli, 0)
  const memRest = (u.memBytes ?? 0) - segs.reduce((s, x) => s + x.memBytes, 0)
  if (cpuRest > (u.cpuMilli ?? 0) * 0.02 || memRest > (u.memBytes ?? 0) * 0.02) {
    segs.push({ id: 'not yet attributed', name: 'not yet attributed', color: 'var(--text-dim)', cpuMilli: Math.max(0, cpuRest), memBytes: Math.max(0, memRest), synthetic: true })
  }
  return segs
}

function sumBy(segs: UsageSegment[], pick: (s: UsageSegment) => number | undefined): number {
  return segs.reduce((acc, s) => acc + (pick(s) ?? 0), 0)
}

// Subtract the hidden segments, never sum the shown ones: the total also counts containers that have
// no reading yet.
function minusUsage(total: ResourceUsage | undefined, hidden: UsageSegment[]): ResourceUsage | undefined {
  if (!total || hidden.length === 0) return total
  return {
    ...total,
    cpuMilli: total.cpuMilli != null ? Math.max(0, total.cpuMilli - sumBy(hidden, (s) => s.cpuMilli)) : total.cpuMilli,
    memBytes: total.memBytes != null ? Math.max(0, total.memBytes - sumBy(hidden, (s) => s.memBytes)) : total.memBytes,
  }
}
function minusBound(total: Resources | undefined, hidden: UsageSegment[], kind: 'req' | 'lim'): Resources | undefined {
  if (!total || hidden.length === 0) return total
  const cpu = kind === 'req' ? (s: UsageSegment) => s.reqCpu : (s: UsageSegment) => s.limCpu
  const mem = kind === 'req' ? (s: UsageSegment) => s.reqMem : (s: UsageSegment) => s.limMem
  return {
    cpuMilli: total.cpuMilli != null ? Math.max(0, total.cpuMilli - sumBy(hidden, cpu)) : total.cpuMilli,
    memBytes: total.memBytes != null ? Math.max(0, total.memBytes - sumBy(hidden, mem)) : total.memBytes,
  }
}

function workloadSegments(wu: WorkloadUsage, by: 'pod' | 'container', workload: string): UsageSegment[] {
  if (by === 'container') return containerSegments(wu.usage, (name) => wu.containerBounds?.[name])
  return wu.pods.map((p, i) => ({
    id: p.name,
    name: podShareName(p.name, workload),
    color: paletteColor(i),
    cpuMilli: p.cpuMilli ?? 0,
    memBytes: p.memBytes ?? 0,
    reqCpu: p.reqCpu,
    reqMem: p.reqMem,
    limCpu: p.limCpu,
    limMem: p.limMem,
  }))
}

export default function ResourceSummary(props: Props) {
  const labels = createMemo(() => Object.entries(props.node.labels ?? {}).sort(([a], [b]) => a.localeCompare(b)))

  const [gaugeBy, setGaugeBy] = createSignal<'pod' | 'container'>(readRawPref('kd:workloadGaugeBy') === 'container' ? 'container' : 'pod')
  const setBy = (v: 'pod' | 'container') => {
    setGaugeBy(v)
    writePref('kd:workloadGaugeBy', v)
  }
  // A new resource or a new split gives the segments other ids, so both reset this.
  const nodeId = createMemo(() => props.node.id)
  const [hidden, setHidden] = createSignal<Set<string>>(() => {
    nodeId()
    gaugeBy()
    return new Set<string>()
  })

  // The Pod total includes the bounds of sidecars, but not of regular init containers.
  const podSegments = createMemo(() =>
    props.node.kind === 'Pod'
      ? containerSegments(props.usage, (name) => {
          const cs = props.node.containerStatuses?.find((s) => s.name === name && (!s.init || s.sidecar))
          return cs && { reqCpu: cs.cpuRequestMilli, reqMem: cs.memRequestBytes, limCpu: cs.cpuLimitMilli, limMem: cs.memLimitBytes }
        })
      : [],
  )
  const podGroups = createMemo(() => {
    const hiddenSegs = podSegments().filter((s) => hidden().has(s.id))
    return drawerResourceBars({
      isNode: props.node.kind === 'Node',
      usage: minusUsage(props.usage, hiddenSegs),
      capacity: props.node.capacityRes,
      allocatable: props.node.allocatable,
      request: minusBound(props.node.requests, hiddenSegs, 'req'),
      limit: minusBound(props.node.limits, hiddenSegs, 'lim'),
      hostCapacity: props.hostCapacity,
    })
  })

  const workloadSegs = createMemo(() => {
    const wu = props.workloadUsage
    return wu ? workloadSegments(wu, gaugeBy(), props.node.name) : []
  })
  const workloadGroups = createMemo(() => {
    const wu = props.workloadUsage
    if (!wu) return []
    const hiddenSegs = workloadSegs().filter((s) => hidden().has(s.id))
    return drawerResourceBars({
      isNode: false,
      usage: minusUsage(wu.usage, hiddenSegs),
      request: minusBound(wu.requests, hiddenSegs, 'req'),
      limit: minusBound(wu.limits, hiddenSegs, 'lim'),
    })
  })

  // Keep one real segment, because an empty gauge says nothing.
  const toggleSegment = (id: string, segs: UsageSegment[]) =>
    setHidden((prev) => {
      const next = new Set<string>(prev)
      if (next.has(id)) {
        next.delete(id)
        return next
      }
      if (segs.filter((s) => !s.synthetic && !next.has(s.id)).length <= 1) return prev
      next.add(id)
      return next
    })

  return (
    <div class="drawer-summary">
      <div
        class={`drawer-hero health-tint-${props.node.health.toLowerCase()}`}
        title={healthHint[props.node.health]}
      >
        <svg class="drawer-hero-icon" viewBox="0 0 14 14" width="34" height="34" aria-hidden="true">
          {kindIcon(props.node.kind)}
        </svg>
        <div class="drawer-hero-text">
          <div class="drawer-kind">{props.node.kind}</div>
          <div class="drawer-name">
            {props.node.name}
            <CopyButton
              text={() => props.node.name}
              title="Copy name"
              altText={() => `${props.node.kind}/${props.node.name}`}
              altTitle="for Kind/name"
            />
          </div>
          {/* A healthy status stays dim, so that trouble stands out. */}
          <Show when={props.node.status}>
            <div
              class="drawer-status"
              style={{ color: props.node.health === 'Healthy' ? 'var(--text-dim)' : healthTextColor(props.node.health) }}
            >
              {props.node.status}
            </div>
          </Show>
        </div>
      </div>
      <Show when={props.node.message}>
        <div class="drawer-message" title={props.node.message}>
          {props.node.message}
        </div>
      </Show>
      <div class="drawer-meta">
        <Show when={props.node.namespace}>
          <span>{props.node.namespace}</span>
        </Show>
        <Show when={props.node.createdAt}>
          <span class="drawer-age" title={props.node.createdAt}>
            {relativeAge(props.node.createdAt!, useNow())} old
          </span>
        </Show>
        <Show when={(props.node.restarts ?? 0) > 0}>
          <span class="drawer-age">↻ {props.node.restarts} restarts</span>
        </Show>
        <Show when={props.node.host}>
          {props.onGoToNode ? (
            <button
              class="drawer-age drawer-host"
              title={`Show Node ${props.node.host} in the Nodes view`}
              onClick={() => props.onGoToNode!(props.node.host!)}
            >
              on {shortNodeName(props.node.host!)}
            </button>
          ) : (
            <span class="drawer-age" title={props.node.host}>on {shortNodeName(props.node.host!)}</span>
          )}
        </Show>
        <Show when={props.node.capacity}>
          <span class="drawer-age">{props.node.capacity}</span>
        </Show>
      </div>
      <Show when={props.node.kind === 'Node' || props.node.kind === 'Pod'}>
        <UsageGauges
          groups={podGroups()}
          segments={props.node.kind === 'Pod' ? podSegments() : undefined}
          hidden={hidden()}
          onToggleSegment={(id) => toggleSegment(id, podSegments())}
          legend
        />
      </Show>
      <Show when={props.workloadUsage}>
        {(wu) => {
          const groupBtn = (v: 'pod' | 'container', label: string, title: string) => (
            <button class={['gauge-group-btn', { active: gaugeBy() === v }]} aria-pressed={`${gaugeBy() === v}`} onClick={() => setBy(v)} title={title}>
              {label}
            </button>
          )
          return (
            <UsageGauges
              groups={workloadGroups()}
              segments={workloadSegs()}
              hidden={hidden()}
              onToggleSegment={(id) => toggleSegment(id, workloadSegs())}
              segmentsLabel={`per ${gaugeBy()}`}
              legend
              caption={
                wu().meteredPods < wu().podCount
                  ? `summed across ${wu().meteredPods} of ${wu().podCount} pods`
                  : `summed across ${wu().podCount} ${wu().podCount === 1 ? 'pod' : 'pods'}`
              }
              controls={
                // With one Pod and one container, both splits look the same.
                <Show when={wu().pods.length > 1 || (wu().usage.containers?.length ?? 0) > 1}>
                  <div class="gauge-groupby" role="group" aria-label="Split the usage fill by">
                    {groupBtn('pod', 'by pod', 'One colour per replica — an uneven pod stands out')}
                    {groupBtn('container', 'by container', 'One colour per container name, summed across replicas — sidecar overhead stands out')}
                  </div>
                </Show>
              }
            />
          )
        }}
      </Show>
      <KindFacts node={props.node} />
      <Show
        when={(props.node.containerStatuses?.length ?? 0) > 0}
        fallback={
          <Show when={(props.node.images?.length ?? 0) > 0}>
            <div class="drawer-images">
              <For each={props.node.images}>{(img) => <ImageRef image={img} wrapClass="drawer-image" />}</For>
            </div>
          </Show>
        }
      >
        <ContainerCards statuses={props.node.containerStatuses ?? []} usage={props.usage} />
      </Show>
      {/* Collapsed, because Helm and kustomize add many labels. */}
      <Show when={labels().length > 0}>
        <details class="drawer-labels">
          <summary>Labels · {labels().length}</summary>
          <div class="label-chips">
            <For each={labels()}>
              {([k, v]) => (
                <button
                  class="label-chip"
                  title={`Copy ${k}${v ? `=${v}` : ''}${v ? ' · Shift+click: value only' : ''}`}
                  onClick={async (e) => {
                    // The browser clears currentTarget when the handler returns, so read it before `await`.
                    const el = e.currentTarget as HTMLButtonElement
                    const text = e.shiftKey && v ? v : (v ? `${k}=${v}` : k)
                    try {
                      await navigator.clipboard.writeText(text)
                      el.classList.add('copied')
                      setTimeout(() => el.classList.remove('copied'), 900)
                    } catch {
                      /* clipboard unavailable */
                    }
                  }}
                >
                  <span class="label-key">{k}</span>
                  <Show when={v}>
                    <span class="label-val">{v}</span>
                  </Show>
                </button>
              )}
            </For>
          </div>
        </details>
      </Show>
    </div>
  )
}
