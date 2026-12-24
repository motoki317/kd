import { createMemo, For, Show } from 'solid-js'
import {
  CAP_BAR_H,
  CAP_BULLET_BAR_GAP,
  CAP_BULLET_BAR_H,
  CAP_BULLET_PAD,
  formatPair,
  formatQuantity,
  type CapRow,
  type CapSeg,
} from '../capacityLayout'
import type { CapResource } from '../resource'
import { tipFromAgg, tipFromNodeUse, tipFromSeg, type CapTipData } from '../capacityTooltips'
import type { KNode } from '../types'

type CapFocusBox = { x: number; y: number; width: number; height: number }

// The 0.5px gap separates adjacent segments. The minimum keeps a tiny segment visible.
const segW = (w: number) => Math.max(0.5, w - 0.5)

export default function CapacityView(props: {
  rows: CapRow[]
  scale: number
  hasUsage: boolean
  resource: CapResource
  selectedId?: string | null
  segFaded: (n: KNode) => boolean
  aggFaded: (key: string) => boolean
  rowFaded: (host: string) => boolean
  onSelect: (id: string) => void
  onSelectBullet: (id: string, focusBox: CapFocusBox) => void
  onToggleRow: (host: string) => void
  onHover: (key: string, tip: CapTipData, e: PointerEvent) => void
  onLeave: () => void
}) {
  return (
    <g class="cap-view">
      <Show when={props.rows.length > 0 && !props.hasUsage}>
        <text class="cap-hint" x={30} y={14}>
          metrics-server unavailable — bars sized by requests
        </text>
      </Show>
      <For each={props.rows}>
        {(row) => {
          const fmt = (v: number | undefined) => formatQuantity(v, props.resource)
          const pods = row.ownCount
          // Near its Pod cap, a node rejects new Pods even with free CPU and memory. Some virtual nodes
          // report a cap of 0, and a Fargate node always runs 1 of 1, so those show only the count.
          const podCap = row.node?.allocatable?.pods
          const showPodCap = podCap !== undefined && podCap > 1
          const totalPods = row.ownCount + row.otherCount
          const podPressure = showPodCap && totalPods / podCap! >= 0.9
          const expandable = pods > 0 || row.otherCount > 0
          // A fold cannot be selected, so its tooltip says what the click does.
          const aggTip = (d: CapTipData): CapTipData =>
            expandable
              ? { ...d, hint: row.expanded ? 'Click to collapse the node row' : 'Click to expand into per-pod cards' }
              : d
          // The node's own reading includes system overhead, which the Pod sum misses.
          const useShown = Math.max(row.useTotal, row.nodeUse ?? 0)
          // Both bars use the unit of the total capacity, so that their labels are comparable.
          const unitRef = row.useCap ?? row.cap
          const reqPair = () => formatPair(row.reqTotal, row.cap, props.resource, unitRef)
          const usePair = () => formatPair(useShown, row.useCap, props.resource, unitRef)
          const segClasses = (s: CapSeg) => ({
            over: s.over,
            near: s.nearLimit,
            faded: props.segFaded(s.node),
            selected: s.node.id === props.selectedId,
            [`h-${s.node.health.toLowerCase()}`]: true,
          })
          const fx = row.x - 34
          const fy = row.y - 6
          const fw = row.width + 42
          const fh = row.height + 12
          return (
            <g
              class={['cap-row', { faded: props.rowFaded(row.host) }]}
              onClick={() => expandable && props.onToggleRow(row.host)}
              role={expandable ? 'button' : undefined}
              tabindex={expandable ? 0 : undefined}
              aria-label={expandable ? `${row.label}, ${pods} pod${pods === 1 ? '' : 's'} — ${row.expanded ? 'collapse' : 'expand'} node` : undefined}
              aria-expanded={expandable ? `${row.expanded}` : undefined}
              onKeyDown={
                expandable
                  ? (e) => {
                      if (e.key === 'Enter' || e.key === ' ') {
                        e.preventDefault()
                        props.onToggleRow(row.host)
                      }
                    }
                  : undefined
              }
            >
              <path
                class={['cap-node-frame', { clickable: expandable, expanded: row.expanded, selected: !!row.node && row.node.id === props.selectedId }]}
                d={`M${fx} ${fy} H${fx + fw - 10} L${fx + fw} ${fy + 10} V${fy + fh} H${fx} Z`}
              />
              {/* CAP_HEADER_INSET reserves this left offset in the row width. */}
              <text class={['cap-row-label', { clickable: expandable }]} x={row.x - 26} y={row.y + 14}>
                <tspan
                  class={['cap-row-host', { clickable: !!row.node, selected: !!row.node && row.node.id === props.selectedId }]}
                  onClick={row.node ? (e) => { e.stopPropagation(); props.onSelect(row.node!.id) } : undefined}
                >
                  <Show when={row.node}>
                    <title>Open node details</title>
                  </Show>
                  {row.label}
                </tspan>
                <tspan class={['cap-row-meta', { 'near-cap': podPressure }]}>
                  {row.otherCount === 0
                    ? showPodCap
                      ? ` · ${totalPods} / ${podCap} pods`
                      : ` · ${pods} pod${pods === 1 ? '' : 's'}`
                    : ` · ${pods} pod${pods === 1 ? '' : 's'} (+${row.otherCount} in other namespaces${
                        showPodCap ? ` · ${totalPods}/${podCap} on node` : ''
                      })`}
                </tspan>
                <Show when={row.overcommit}>
                  <tspan class="cap-warn"> · overcommit</tspan>
                </Show>
                <Show when={row.node?.status?.includes('SchedulingDisabled')}>
                  <tspan class="cap-cordoned">
                    {' · cordoned'}
                    <title>Scheduling disabled — new pods will not land on this node</title>
                  </tspan>
                </Show>
              </text>

              <text class="cap-axis-label" x={row.x - 6} y={row.reqBarY + 12}>Req<title>Reserved by pod requests</title></text>
              <rect class="cap-track req" x={row.x} y={row.reqBarY} width={row.trackW} height={CAP_BAR_H} rx="2" />
              <For each={row.reqSegs}>
                {(s) => (
                  <rect
                    class={['cap-seg req', { faded: props.segFaded(s.node), selected: s.node.id === props.selectedId, [`h-${s.node.health.toLowerCase()}`]: true }]}
                    x={s.x}
                    y={s.y}
                    width={segW(s.width)}
                    height={s.height}
                    onClick={(e) => { e.stopPropagation(); props.onSelect(s.node.id) }}
                    onPointerMove={(e) => props.onHover(s.node.id, tipFromSeg(s, 'req', props.resource), e)}
                    onPointerLeave={() => props.onLeave()}
                  />
                )}
              </For>
              <Show when={row.smallReqSeg}>
                {(o) => (
                  <rect
                    class={['cap-seg req small', { faded: props.aggFaded(`small:${row.host}`) }]}
                    x={o().x}
                    y={o().y}
                    width={segW(o().width)}
                    height={o().height}
                    onPointerMove={(e) => props.onHover(`small:${row.host}`, aggTip(tipFromAgg(o(), 'req', props.resource)), e)}
                    onPointerLeave={() => props.onLeave()}
                  />
                )}
              </Show>
              <Show when={row.otherReqSeg}>
                {(o) => (
                  <rect
                    class={['cap-seg req other', { faded: props.aggFaded(`other:${row.host}`) }]}
                    x={o().x}
                    y={o().y}
                    width={segW(o().width)}
                    height={o().height}
                    onPointerMove={(e) => props.onHover(`other:${row.host}`, aggTip(tipFromAgg(o(), 'req', props.resource)), e)}
                    onPointerLeave={() => props.onLeave()}
                  />
                )}
              </Show>
              <text class="cap-bar-value" x={row.x + Math.max(row.trackW, row.reqTotal * props.scale) + 8} y={row.reqBarY + 12}>
                <tspan class="cap-bar-value-strong">{reqPair().value}</tspan>
                {row.cap !== undefined ? ` / ${reqPair().cap}` : ''}
              </text>

              <text class="cap-axis-label" x={row.x - 6} y={row.trackY + 12}>Use<title>In use right now</title></text>
              <rect class="cap-track use" x={row.x} y={row.trackY} width={row.useTrackW} height={CAP_BAR_H} rx="2" />
              <Show when={row.nodeUse !== undefined}>
                <rect
                  class="cap-track-nodeuse"
                  x={row.x}
                  y={row.trackY}
                  width={Math.max(0, Math.min(row.nodeUse! * props.scale, row.useTrackW))}
                  height={CAP_BAR_H}
                  onPointerMove={(e) => { e.stopPropagation(); props.onHover(`overhead:${row.host}`, tipFromNodeUse(row, props.resource), e) }}
                  onPointerLeave={() => props.onLeave()}
                />
              </Show>
              <For each={row.useSegs}>
                {(s) => (
                  <Show when={s.width > 0}>
                    <g
                      class="cap-seg-g"
                      onClick={(e) => { e.stopPropagation(); props.onSelect(s.node.id) }}
                      onPointerMove={(e) => props.onHover(s.node.id, tipFromSeg(s, 'use', props.resource), e)}
                      onPointerLeave={() => props.onLeave()}
                    >
                      <rect
                        class={['cap-seg use', segClasses(s)]}
                        x={s.x}
                        y={s.y}
                        width={segW(s.width)}
                        height={s.height}
                      />
                      <Show when={s.over && !props.segFaded(s.node)}>
                        <rect class="cap-burst-overlay" x={s.x} y={s.y} width={segW(s.width)} height={s.height} />
                      </Show>
                      {/* A fixed size, because an outline disappears on a segment of a few pixels. */}
                      <Show when={s.nearLimit && !props.segFaded(s.node)}>
                        <path
                          class="cap-near-marker"
                          d={`M ${s.x + s.width / 2 - 5} ${s.y - 7} L ${s.x + s.width / 2 + 5} ${s.y - 7} L ${s.x + s.width / 2} ${s.y - 1.5} Z`}
                        />
                      </Show>
                    </g>
                  </Show>
                )}
              </For>
              <Show when={row.smallUseSeg}>
                {(o) => (
                  <rect
                    class={['cap-seg use small', { faded: props.aggFaded(`small:${row.host}`) }]}
                    x={o().x}
                    y={o().y}
                    width={segW(o().width)}
                    height={o().height}
                    onPointerMove={(e) => props.onHover(`small:${row.host}`, aggTip(tipFromAgg(o(), 'use', props.resource)), e)}
                    onPointerLeave={() => props.onLeave()}
                  />
                )}
              </Show>
              <Show when={row.otherUseSeg}>
                {(o) => (
                  <rect
                    class={['cap-seg use other', { faded: props.aggFaded(`other:${row.host}`) }]}
                    x={o().x}
                    y={o().y}
                    width={segW(o().width)}
                    height={o().height}
                    onPointerMove={(e) => props.onHover(`other:${row.host}`, aggTip(tipFromAgg(o(), 'use', props.resource)), e)}
                    onPointerLeave={() => props.onLeave()}
                  />
                )}
              </Show>
              <Show when={row.cap !== undefined && (row.overcommit || useShown > row.cap)}>
                <line class="cap-capline" x1={row.x + row.trackW} y1={row.trackY - 3} x2={row.x + row.trackW} y2={row.reqBarY + CAP_BAR_H + 3} />
              </Show>
              {/* Against the total capacity, because usage can reach into the part reserved for the system. */}
              <text class="cap-bar-value" x={row.x + Math.max(row.useTrackW, useShown * props.scale) + 8} y={row.trackY + 12}>
                <tspan class="cap-bar-value-strong">{usePair().value}</tspan>
                {row.useCap !== undefined ? ` / ${usePair().cap}` : ''}
              </text>

              {/* Both bars fill with usage, so the Req bar shows how much of the request is used. */}
              <For each={row.bullets}>
                {(b) => {
                  const reqY = b.y + CAP_BULLET_BAR_H + CAP_BULLET_BAR_GAP
                  const hClass = `h-${b.node.health.toLowerCase()}`
                  const selected = () => b.node.id === props.selectedId
                  const box = b.box!
                  // Zoom to the bars, not the card: the card of a low-usage Pod is mostly empty.
                  const focusBox = { x: box.x, y: box.y, width: b.focusW ?? box.width, height: box.height }
                  return (
                    <g
                      class={['cap-bullet', { faded: props.segFaded(b.node) }]}
                      onClick={(e) => { e.stopPropagation(); props.onSelectBullet(b.node.id, focusBox) }}
                      onPointerMove={(e) => props.onHover(b.node.id, tipFromSeg(b, 'use', props.resource), e)}
                      onPointerLeave={() => props.onLeave()}
                    >
                      <rect class={['cap-bullet-frame', { selected: selected() }]} x={box.x} y={box.y} width={box.width} height={box.height} rx="6" />
                      <text class="cap-bullet-name" x={box.x + 8} y={box.y + CAP_BULLET_PAD + 10}>{b.node.name}</text>
                      <CapBulletBar x={b.x} y={b.y} value={b.use} refVal={b.lim} scale={props.scale} axis="Use" barClass="use" valueStr={fmt(b.use)} refStr={b.lim !== undefined ? fmt(b.lim) : undefined} hClass={hClass} selected={selected()} />
                      <CapBulletBar x={b.x} y={reqY} value={b.use} refVal={b.req} scale={props.scale} axis="Req" barClass="req" valueStr={fmt(b.use)} refStr={b.req !== undefined ? fmt(b.req) : undefined} hClass={hClass} selected={selected()} />
                    </g>
                  )
                }}
              </For>
              <Show when={row.otherBullet}>
                {(o) => {
                  const reqY = () => o().y + CAP_BULLET_BAR_H + CAP_BULLET_BAR_GAP
                  const box = () => o().box!
                  return (
                    <g
                      class={['cap-bullet other', { faded: props.aggFaded(`other:${row.host}`) }]}
                      onPointerMove={(e) => props.onHover(`other:${row.host}`, aggTip(tipFromAgg(o(), 'use', props.resource)), e)}
                      onPointerLeave={() => props.onLeave()}
                    >
                      <rect class="cap-bullet-frame" x={box().x} y={box().y} width={box().width} height={box().height} rx="6" />
                      <text class="cap-bullet-name" x={box().x + 8} y={box().y + CAP_BULLET_PAD + 10}>
                        other namespaces · {o().count} pod{o().count === 1 ? '' : 's'}
                      </text>
                      <CapBulletBar x={o().x} y={o().y} value={o().use} scale={props.scale} axis="Use" barClass="use" valueStr={fmt(o().use)} other />
                      <CapBulletBar x={o().x} y={reqY()} value={o().req} scale={props.scale} axis="Req" barClass="req" valueStr={fmt(o().req)} other />
                    </g>
                  )
                }}
              </Show>
            </g>
          )
        }}
      </For>
    </g>
  )
}

function CapBulletBar(props: {
  x: number
  y: number
  value: number
  refVal?: number // request (Req bar) or limit (Use bar)
  scale: number
  axis: string
  barClass: string
  valueStr: string
  refStr?: string
  hClass?: string
  selected?: boolean
  other?: boolean
}) {
  const fill = createMemo(() => Math.max(1, props.value * props.scale))
  const refLen = createMemo(() => (props.refVal !== undefined ? Math.max(1, props.refVal * props.scale) : 0))
  const extent = createMemo(() => Math.max(fill(), refLen()))
  const over = createMemo(() => props.refVal !== undefined && fill() > refLen() + 0.5)
  return (
    <>
      <text class="cap-axis-label" x={props.x - 6} y={props.y + 9}>
        {props.axis}
        <title>{props.axis === 'Req' ? 'Reserved by pod requests' : 'In use right now'}</title>
      </text>
      <rect class={`cap-track ${props.barClass}`} x={props.x} y={props.y} width={extent()} height={CAP_BULLET_BAR_H} rx="2" />
      <rect
        class={[`cap-seg ${props.barClass}`, { [props.hClass ?? 'h-healthy']: !props.other, other: !!props.other, selected: !!props.selected }]}
        x={props.x}
        y={props.y}
        width={fill()}
        height={CAP_BULLET_BAR_H}
        rx="2"
      />
      <Show when={over()}>
        <rect class={`cap-burst-overlay ${props.barClass}`} x={props.x + refLen()} y={props.y} width={Math.max(1, fill() - refLen())} height={CAP_BULLET_BAR_H} />
      </Show>
      <Show when={props.refVal !== undefined}>
        <line class="cap-bullet-tick" x1={props.x + refLen()} y1={props.y - 1} x2={props.x + refLen()} y2={props.y + CAP_BULLET_BAR_H + 1} />
      </Show>
      <text class="cap-bar-value" x={props.x + extent() + 8} y={props.y + 9}>
        <tspan class="cap-bar-value-strong">{props.valueStr}</tspan>
        {props.refStr ? ` / ${props.refStr}` : ''}
      </text>
    </>
  )
}
