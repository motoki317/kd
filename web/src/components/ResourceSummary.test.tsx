import { cleanup, fireEvent, render } from '../testing'
import { flush } from 'solid-js'
import { afterEach, describe, expect, it } from 'vitest'
import ResourceSummary from './ResourceSummary'
import { isFloatingImageTag, parseImageRef } from './ImageRef'
import type { KNode } from '../types'

afterEach(cleanup)

const base = {}

describe('ResourceSummary hero health gloss', () => {
  it('explains the health-tint colour via a title gloss — gray "Unknown" reads as a fault otherwise', () => {
    const node: KNode = { id: 'x', kind: 'VMServiceScrape', name: 'metrics', health: 'Unknown' }
    const { container } = render(() => <ResourceSummary node={node} {...base} />)
    const hero = container.querySelector('.drawer-hero')
    expect(hero?.getAttribute('title')).toContain("can't classify")
  })
  it('carries the matching gloss for a healthy resource too (consistent with the sidebar dots)', () => {
    const node: KNode = { id: 'd', kind: 'Deployment', name: 'web', health: 'Healthy' }
    const { container } = render(() => <ResourceSummary node={node} {...base} />)
    expect(container.querySelector('.drawer-hero')?.getAttribute('title')?.toLowerCase()).toContain('healthy')
  })
  // jsdom cannot measure the height cap, so this checks only the class that the CSS uses.
  it('exposes a .drawer-summary root so the expanded drawer can reclaim its height for the tab panel', () => {
    const node: KNode = { id: 'd', kind: 'Deployment', name: 'web', health: 'Healthy' }
    const { container } = render(() => <ResourceSummary node={node} {...base} />)
    expect(container.querySelector('.drawer-summary')).toBeTruthy()
  })
})

describe('ResourceSummary container status dots', () => {
  const podWith = (statuses: KNode['containerStatuses']): KNode => ({
    id: 'p', kind: 'Pod', name: 'job-x', health: 'Healthy', containerStatuses: statuses,
  })
  it('grays a cleanly-terminated container — green is reserved for a live, running container', () => {
    const { container } = render(() => (
      <ResourceSummary node={podWith([{ name: 'main', ready: false, state: 'Terminated: Completed' }])} {...base} />
    ))
    const card = container.querySelector('.container-card')!
    expect(card.classList.contains('done')).toBe(true)
    expect(card.classList.contains('h-healthy')).toBe(false)
    const dot = card.querySelector('.dot') as HTMLElement
    expect(dot.style.background).toContain('--text-dim')
    expect(card.classList.contains('not-ready')).toBe(false)
  })
  it('keeps green for a running, ready container and red for a failed termination', () => {
    const { container } = render(() => (
      <ResourceSummary
        node={podWith([
          { name: 'app', ready: true, state: 'Running' },
          { name: 'sidecar', ready: false, state: 'Terminated: Error' },
        ])}
        {...base}
      />
    ))
    const cards = container.querySelectorAll('.container-card')
    expect(cards[0].classList.contains('h-healthy')).toBe(true)
    expect(cards[1].classList.contains('h-degraded')).toBe(true)
  })
  it('stacks the summed pod gauge by container with a legend, and the cards carry no bars', () => {
    const mi = 1024 * 1024
    const { container } = render(() => (
      <ResourceSummary
        node={{
          ...podWith([
            { name: 'app', ready: true, state: 'Running', cpuRequestMilli: 100, cpuLimitMilli: 500, memLimitBytes: 256 * mi },
            { name: 'sidecar', ready: true, state: 'Running' },
          ]),
          limits: { cpuMilli: 500, memBytes: 256 * mi },
        }}
        {...base}
        usage={{
          cpuMilli: 300,
          memBytes: 300 * mi,
          containers: [
            { name: 'app', cpuMilli: 250, memBytes: 240 * mi }, // about 94% of its own limit
            { name: 'sidecar', cpuMilli: 50, memBytes: 60 * mi },
          ],
        }}
      />
    ))
    const gauges = [...container.querySelectorAll('.pod-metrics')]
    expect(gauges.length).toBe(1)
    expect(gauges[0].closest('.container-card')).toBeNull()
    expect(container.querySelector('.container-card .pod-metrics')).toBeNull()
    expect(container.querySelector('.metric-fill-stack')).toBeTruthy()
    expect([...container.querySelectorAll('.metric-legend-item')].map((e) => e.textContent?.trim())).toEqual(['app', 'sidecar'])
    expect(container.querySelectorAll('.container-swatch').length).toBe(2)
    expect(gauges[0].querySelector('.metric-val b')?.textContent).toBe('300m')
    expect(gauges[0].textContent).toContain('/ 500m')
    const warn = container.querySelectorAll('.container-near-limit')
    expect(warn.length).toBe(1)
    expect(warn[0].textContent).toContain('240Mi')
    expect(warn[0].textContent).toContain('OOM')
    expect(warn[0].closest('.container-card')?.querySelector('.container-name')?.textContent).toBe('app')
  })
  it('segments the pod gauge by container even when no per-container bounds are declared', () => {
    const { container } = render(() => (
      <ResourceSummary
        node={podWith([
          { name: 'app', ready: true, state: 'Running', cpuLimitMilli: 500 },
          { name: 'sidecar', ready: true, state: 'Running' },
        ])}
        {...base}
        usage={{
          cpuMilli: 210,
          containers: [
            { name: 'app', cpuMilli: 200 },
            { name: 'sidecar', cpuMilli: 10 },
          ],
        }}
        hostCapacity={{ cpuMilli: 4000 }}
      />
    ))
    const top = container.querySelector('.pod-metrics')!
    expect(top.querySelector('.metric-sublabel')?.textContent).toBe('Node')
    expect(top.querySelector('.metric-fill-stack')).toBeTruthy()
    expect([...container.querySelectorAll('.metric-legend-item')].map((e) => e.textContent?.trim())).toEqual(['app', 'sidecar'])
    expect(container.querySelector('.container-card .pod-metrics')).toBeNull()
  })
  it('subtracts native sidecar bounds while keeping an ephemeral segment without a bound', () => {
    const mi = 1024 * 1024
    const { container } = render(() => (
      <ResourceSummary
        node={{
          ...podWith([
            { name: 'app', ready: true, state: 'Running', cpuRequestMilli: 50, cpuLimitMilli: 100, memRequestBytes: 64 * mi, memLimitBytes: 128 * mi },
            { name: 'proxy', init: true, sidecar: true, ready: true, state: 'Running', cpuRequestMilli: 20, cpuLimitMilli: 40, memRequestBytes: 32 * mi, memLimitBytes: 64 * mi },
            { name: 'init-migrate', init: true, ready: false, state: 'Terminated: Completed', cpuRequestMilli: 900, cpuLimitMilli: 2000 },
            { name: 'debugger', ephemeral: true, ready: false, state: 'Running' },
          ]),
          requests: { cpuMilli: 70, memBytes: 96 * mi },
          limits: { cpuMilli: 140, memBytes: 192 * mi },
        }}
        usage={{
          cpuMilli: 40, memBytes: 73 * mi,
          containers: [
            { name: 'app', cpuMilli: 30, memBytes: 50 * mi },
            { name: 'proxy', cpuMilli: 8, memBytes: 20 * mi },
            { name: 'debugger', cpuMilli: 2, memBytes: 3 * mi },
          ],
        }}
      />
    ))
    const readings = () => [...container.querySelectorAll('.pod-metrics .metric-val')].map(e => e.textContent?.replace(/\s+/g, ' ').trim())
    const legend = (name: string) => [...container.querySelectorAll('.metric-legend-item')].find(e => e.textContent?.trim() === name) as HTMLElement
    const full = ['40m / 140m', '40m / 70m', '73Mi / 192Mi', '73Mi / 96Mi']
    expect(readings()).toEqual(full)
    expect([...container.querySelectorAll('.metric-legend-item')].map(e => e.textContent?.trim())).toEqual(['app', 'proxy', 'debugger'])
    expect(container.querySelector('.metric-fill-stack')?.getAttribute('aria-label')).toContain('debugger 2m')
    legend('debugger').click()
    flush()
    expect(readings()).toEqual(['38m / 140m', '38m / 70m', '70Mi / 192Mi', '70Mi / 96Mi'])
    legend('debugger').click()
    flush()
    expect(readings()).toEqual(full)
    legend('proxy').click()
    flush()
    expect(readings()).toEqual(['32m / 100m', '32m / 50m', '53Mi / 128Mi', '53Mi / 64Mi'])
    legend('proxy').click()
    flush()
    expect(readings()).toEqual(full)
  })
  it('keeps a metered regular init segment without subtracting its excluded bound or an unmetered app bound', () => {
    const { container } = render(() => (
      <ResourceSummary
        node={{
          ...podWith([
            { name: 'app', ready: false, state: 'Waiting: PodInitializing', cpuRequestMilli: 50 },
            { name: 'proxy', init: true, sidecar: true, ready: true, state: 'Running', cpuRequestMilli: 20 },
            { name: 'init-migrate', init: true, ready: false, state: 'Running', cpuRequestMilli: 900 },
          ]),
          requests: { cpuMilli: 70 },
        }}
        usage={{ cpuMilli: 15, containers: [{ name: 'proxy', cpuMilli: 5 }, { name: 'init-migrate', cpuMilli: 10 }] }}
      />
    ))
    const reading = () => container.querySelector('.pod-metrics .metric-val')?.textContent?.replace(/\s+/g, ' ').trim()
    expect(reading()).toBe('15m / 70m')
    const init = [...container.querySelectorAll('.metric-legend-item')].find(e => e.textContent?.trim() === 'init-migrate') as HTMLElement
    init.click()
    flush()
    expect(reading()).toBe('5m / 70m')
  })
  it('clicking a legend container hides it and regauges the fill and ceiling against the rest', () => {
    const mi = 1024 * 1024
    const { container } = render(() => (
      <ResourceSummary
        node={{
          ...podWith([
            { name: 'app', ready: true, state: 'Running', cpuLimitMilli: 500, memLimitBytes: 256 * mi },
            { name: 'sidecar', ready: true, state: 'Running', cpuLimitMilli: 100, memLimitBytes: 64 * mi },
          ]),
          limits: { cpuMilli: 600, memBytes: 320 * mi },
        }}
        {...base}
        usage={{
          cpuMilli: 300,
          memBytes: 300 * mi,
          containers: [
            { name: 'app', cpuMilli: 250, memBytes: 240 * mi },
            { name: 'sidecar', cpuMilli: 50, memBytes: 60 * mi },
          ],
        }}
      />
    ))
    const cpu = () => container.querySelector('.metric-group .metric-val')?.textContent?.replace(/\s+/g, ' ').trim()
    expect(cpu()).toBe('300m / 600m')
    const sidecar = [...container.querySelectorAll('.metric-legend-item')].find((e) => e.textContent?.trim() === 'sidecar') as HTMLElement
    expect(sidecar.tagName).toBe('BUTTON')
    sidecar.click()
    flush()
    expect(sidecar.classList.contains('legend-off')).toBe(true)
    expect(sidecar.getAttribute('aria-pressed')).toBe('false')
    expect(cpu()).toBe('250m / 500m')
  })
  it('keeps a container in its legend color when it is the only one drawn', () => {
    const { container } = render(() => (
      <ResourceSummary
        node={{
          ...podWith([
            { name: 'app', ready: true, state: 'Running', cpuLimitMilli: 500 },
            { name: 'side', ready: true, state: 'Running', cpuLimitMilli: 500 },
          ]),
          limits: { cpuMilli: 1000 },
        }}
        {...base}
        usage={{ cpuMilli: 300, containers: [{ name: 'app', cpuMilli: 0 }, { name: 'side', cpuMilli: 300 }] }}
      />
    ))
    const swatch = [...container.querySelectorAll('.metric-legend-item')]
      .find((e) => e.textContent?.trim() === 'side')!
      .querySelector('.container-swatch') as HTMLElement
    const segs = [...container.querySelectorAll('.metric-seg')] as HTMLElement[]
    expect(segs.map((s) => s.style.background)).toEqual([swatch.style.background])
  })
  it('refuses to hide the last shown container, keeping the gauge non-empty', () => {
    const { container } = render(() => (
      <ResourceSummary
        node={{
          ...podWith([
            { name: 'app', ready: true, state: 'Running', cpuLimitMilli: 500 },
            { name: 'sidecar', ready: true, state: 'Running', cpuLimitMilli: 100 },
          ]),
          limits: { cpuMilli: 600 },
        }}
        {...base}
        usage={{ cpuMilli: 300, containers: [{ name: 'app', cpuMilli: 250 }, { name: 'sidecar', cpuMilli: 50 }] }}
      />
    ))
    const item = (n: string) => [...container.querySelectorAll('.metric-legend-item')].find((e) => e.textContent?.trim() === n) as HTMLElement
    item('sidecar').click()
    flush()
    expect(item('sidecar').classList.contains('legend-off')).toBe(true)
    item('app').click()
    expect(item('app').classList.contains('legend-off')).toBe(false)
    expect(container.querySelector('.metric-group')).toBeTruthy()
  })
  it('does not make the synthetic "not yet attributed" segment a toggle', () => {
    const { container } = render(() => (
      <ResourceSummary
        node={{
          ...podWith([
            { name: 'app', ready: true, state: 'Running', cpuLimitMilli: 500 },
            { name: 'sidecar', ready: true, state: 'Running', cpuLimitMilli: 100 },
          ]),
          limits: { cpuMilli: 600 },
        }}
        {...base}
        usage={{ cpuMilli: 300, containers: [{ name: 'app', cpuMilli: 200 }, { name: 'sidecar', cpuMilli: 50 }] }}
      />
    ))
    const legend = [...container.querySelectorAll('.metric-legend-item')]
    expect(legend.map((e) => e.textContent?.trim())).toEqual(['app', 'sidecar', 'not yet attributed'])
    expect(legend.find((e) => e.textContent?.trim() === 'app')?.tagName).toBe('BUTTON')
    expect(legend.find((e) => e.textContent?.trim() === 'not yet attributed')?.tagName).toBe('SPAN')
  })
  it('dates the restart count when the last exit time is known', () => {
    // 60 s more than 2 h, because the app clock is slightly behind Date.now().
    const twoHoursAgo = new Date(Date.now() - (2 * 3600 + 60) * 1000).toISOString()
    const { container } = render(() => (
      <ResourceSummary
        node={podWith([
          { name: 'app', ready: true, state: 'Running', restarts: 3, lastRestartAt: twoHoursAgo },
          { name: 'sidecar', ready: true, state: 'Running', restarts: 1 },
        ])}
        {...base}
      />
    ))
    const chips = container.querySelectorAll('.container-restarts')
    expect(chips[0].textContent).toBe('↻ 3 · 2h ago')
    expect(chips[0].getAttribute('title')).toContain('the last one 2h ago')
    expect(chips[1].textContent).toBe('↻ 1')
  })
  it('says "not ready" in words on a Running container failing its readiness probe', () => {
    const { container } = render(() => (
      <ResourceSummary node={podWith([{ name: 'main', ready: false, state: 'Running' }])} {...base} />
    ))
    const state = container.querySelector('.container-state')!
    expect(state.textContent).toBe('Running · not ready')
    expect(state.getAttribute('title')).toContain('readiness probe')
    const { container: ok } = render(() => (
      <ResourceSummary node={podWith([{ name: 'main', ready: true, state: 'Running' }])} {...base} />
    ))
    expect(ok.querySelector('.container-state')?.textContent).toBe('Running')
  })
  it('collapses the init-containers section by default once every init step has completed', () => {
    const { container } = render(() => (
      <ResourceSummary
        node={podWith([
          { name: 'setup', ready: false, state: 'Terminated: Completed', init: true },
          { name: 'migrate', ready: false, state: 'Terminated: Completed', init: true },
          { name: 'app', ready: true, state: 'Running' },
        ])}
        {...base}
      />
    ))
    const init = container.querySelector('.container-group-init') as HTMLDetailsElement
    expect(init?.tagName.toLowerCase()).toBe('details')
    expect(init.hasAttribute('open')).toBe(false)
    expect(init.querySelector('summary')).toBeTruthy()
    expect(init.querySelector('.container-group-note')?.textContent).toBe('done')
    expect(init.querySelectorAll('.container-card').length).toBe(2)
    const appGroup = [...container.querySelectorAll('.container-group')].find((g) => !g.classList.contains('container-group-init'))!
    expect(appGroup.tagName.toLowerCase()).toBe('div')
  })
  it('keeps the init-containers section expanded while an init step is still running or failed', () => {
    const { container } = render(() => (
      <ResourceSummary
        node={podWith([
          { name: 'setup', ready: false, state: 'Terminated: Completed', init: true },
          { name: 'migrate', ready: false, state: 'Running', init: true },
          { name: 'app', ready: false, state: 'Waiting: PodInitializing' },
        ])}
        {...base}
      />
    ))
    expect(container.querySelector('.drawer-containers .container-group-init')).toBeNull()
    const initGroup = [...container.querySelectorAll('.container-group')].find(
      (g) => g.querySelector('.container-group-head')?.textContent?.startsWith('Init'),
    )!
    expect(initGroup.tagName.toLowerCase()).toBe('div')
    expect(initGroup.querySelectorAll('.container-card').length).toBe(2)
  })
})

describe('ResourceSummary pod usage gauges', () => {
  const pod: KNode = {
    id: 'p1',
    kind: 'Pod',
    name: 'web-1',
    health: 'Healthy',
    requests: { cpuMilli: 100, memBytes: 256 * 1024 * 1024 },
    limits: { cpuMilli: 500, memBytes: 512 * 1024 * 1024 },
  }
  it('renders a Lim bar over a Req bar per resource, each filled by usage against its own bound', () => {
    const usage = { cpuMilli: 120, memBytes: 300 * 1024 * 1024 }
    const { container } = render(() => <ResourceSummary node={pod} {...base} usage={usage} />)
    expect([...container.querySelectorAll('.metric-group-label')].map((e) => e.textContent)).toEqual(['CPU', 'Mem'])
    const rows = container.querySelectorAll('.pod-metrics .metric-row')
    expect(rows.length).toBe(4)
    expect([...rows].map((r) => r.querySelector('.metric-sublabel')?.textContent)).toEqual(['Lim', 'Req', 'Lim', 'Req'])
    expect(rows[0].querySelector('.metric-val b')?.textContent).toBe('120m')
    expect(rows[0].textContent).toContain('Lim')
    expect(rows[0].textContent).toContain('/ 500m')
    expect(rows[1].querySelector('.metric-val b')?.textContent).toBe('120m')
    expect(rows[1].textContent).toContain('/ 100m')
    expect(container.querySelector('.metric-fill-stack')).toBeNull()
    expect(container.querySelector('.metric-legend')).toBeNull()
  })
  it('sizes each bar to its bound and hatches the overshoot when usage runs past a shorter bound', () => {
    // CPU usage is 120m, the limit is 500m, and the request is 100m. The scale ends at the limit.
    const usage = { cpuMilli: 120, memBytes: 100 * 1024 * 1024 }
    const { container } = render(() => <ResourceSummary node={pod} {...base} usage={usage} />)
    const rows = container.querySelectorAll('.pod-metrics .metric-row')
    expect((rows[0].querySelector('.metric-fill') as HTMLElement).style.width).toBe('24%')
    expect((rows[1].querySelector('.metric-fill') as HTMLElement).style.width).toBe('24%')
    // The usage is above the request, so the Req track extends to the usage.
    expect((rows[0].querySelector('.metric-track') as HTMLElement).style.width).toBe('100%')
    expect((rows[1].querySelector('.metric-track') as HTMLElement).style.width).toBe('24%')
    expect(rows[0].querySelector('.metric-burst')).toBeNull()
    expect(rows[1].querySelector('.metric-burst')).toBeTruthy()
  })
  it('falls back to the host-node capacity as the ceiling for an unconstrained pod', () => {
    const noBounds: KNode = { id: 'p2', kind: 'Pod', name: 'web-2', health: 'Healthy', host: 'ip-10-0-0-1' }
    const { container } = render(() => (
      <ResourceSummary node={noBounds} {...base} usage={{ cpuMilli: 200 }} hostCapacity={{ cpuMilli: 4000 }} />
    ))
    const cpu = container.querySelector('.pod-metrics .metric-row')!
    expect(cpu.querySelector('.metric-sublabel')?.textContent).toBe('Node')
    expect(cpu.querySelector('.metric-bar.unconstrained')).toBeNull()
    expect(cpu.textContent).toContain('/ 4')
  })
  it('shows a dashed unconstrained track when there is no bound and no host capacity at all', () => {
    const noBounds: KNode = { id: 'p3', kind: 'Pod', name: 'web-3', health: 'Healthy' }
    const { container } = render(() => <ResourceSummary node={noBounds} {...base} usage={{ cpuMilli: 18 }} />)
    const cpu = container.querySelector('.pod-metrics .metric-row')!
    expect(cpu.querySelector('.metric-bar.unconstrained')).toBeTruthy()
    expect(cpu.querySelector('.metric-fill')).toBeNull()
    expect(cpu.textContent).toContain('unset')
  })
  it('shows the bars (empty) from spec bounds even without metrics, but nothing for an unrelated kind', () => {
    const { container } = render(() => <ResourceSummary node={pod} {...base} />)
    const rows = container.querySelectorAll('.pod-metrics .metric-row')
    expect(rows.length).toBe(4)
    expect([...rows].every((r) => r.querySelector('.metric-fill') === null)).toBe(true)
    // CPU is 100m of 500m, and memory is 256Mi of 512Mi.
    expect([...rows].map((r) => (r.querySelector('.metric-track') as HTMLElement).style.width)).toEqual(['100%', '20%', '100%', '50%'])
    expect(rows[0].textContent).toContain('/ 500m')
    cleanup()
    const svc: KNode = { id: 's', kind: 'Service', name: 'web', health: 'Healthy' }
    const withUsage = render(() => <ResourceSummary node={svc} {...base} usage={{ cpuMilli: 50 }} />)
    expect(withUsage.container.querySelector('.pod-metrics')).toBeNull()
  })
  it('renders a workload rollup with Lim/Req bars and a "summed across N pods" caption', () => {
    const mi = 1024 * 1024
    const dep: KNode = { id: 'd1', kind: 'Deployment', name: 'web', health: 'Healthy' }
    const workloadUsage = {
      usage: { cpuMilli: 240, memBytes: 600 * mi },
      requests: { cpuMilli: 200, memBytes: 512 * mi },
      limits: { cpuMilli: 1000, memBytes: 1024 * mi },
      podCount: 3,
      meteredPods: 3,
      pods: [
        { name: 'web-6d9f-aa', cpuMilli: 80, memBytes: 200 * mi },
        { name: 'web-6d9f-bb', cpuMilli: 80, memBytes: 200 * mi },
        { name: 'web-6d9f-cc', cpuMilli: 80, memBytes: 200 * mi },
      ],
    }
    const { container } = render(() => <ResourceSummary node={dep} {...base} workloadUsage={workloadUsage} />)
    const rows = container.querySelectorAll('.pod-metrics .metric-row')
    expect(rows.length).toBe(4)
    expect(rows[0].querySelector('.metric-val b')?.textContent).toBe('0.24')
    expect(rows[0].textContent).toContain('/ 1')
    expect(rows[1].textContent).toContain('/ 0.2')
    expect(container.querySelector('.metric-caption')?.textContent).toBe('summed across 3 pods')
  })
  it('splits the workload fill by pod by default, with a persisted toggle to per-container', () => {
    localStorage.removeItem('kd:workloadGaugeBy')
    const mi = 1024 * 1024
    const dep: KNode = { id: 'd3', kind: 'Deployment', name: 'web', health: 'Healthy' }
    const workloadUsage = {
      usage: {
        cpuMilli: 300,
        memBytes: 600 * mi,
        containers: [
          { name: 'app', cpuMilli: 250, memBytes: 500 * mi },
          { name: 'sidecar', cpuMilli: 50, memBytes: 100 * mi },
        ],
      },
      limits: { cpuMilli: 1000, memBytes: 1024 * mi },
      podCount: 2,
      meteredPods: 2,
      pods: [
        { name: 'web-6d9f-aaaaa', cpuMilli: 100, memBytes: 200 * mi },
        { name: 'web-6d9f-bbbbb', cpuMilli: 200, memBytes: 400 * mi },
      ],
    }
    const { container } = render(() => <ResourceSummary node={dep} {...base} workloadUsage={workloadUsage} />)
    const segs = () => [...container.querySelectorAll('.metric-fill-stack')][0].querySelectorAll('.metric-seg')
    expect([...segs()].map((s) => s.getAttribute('title'))).toEqual(['…-aaaaa · 100m', '…-bbbbb · 200m'])
    expect(container.querySelector('.metric-fill-stack')?.getAttribute('aria-label')).toBe('per pod: …-aaaaa 100m, …-bbbbb 200m')
    expect([...container.querySelectorAll('.metric-legend-item')].map((l) => l.textContent)).toEqual(['…-aaaaa', '…-bbbbb'])
    const btn = [...container.querySelectorAll('.gauge-group-btn')].find((b) => b.textContent === 'by container')!
    expect(btn.getAttribute('aria-pressed')).toBe('false')
    fireEvent.click(btn)
    expect([...segs()].map((s) => s.getAttribute('title'))).toEqual(['app · 250m', 'sidecar · 50m'])
    expect(btn.getAttribute('aria-pressed')).toBe('true')
    expect(localStorage.getItem('kd:workloadGaugeBy')).toBe('container')
    localStorage.removeItem('kd:workloadGaugeBy')
  })
  it('stacks the per-container split with an explicit segment for unattributed usage', () => {
    localStorage.setItem('kd:workloadGaugeBy', 'container')
    const dep: KNode = { id: 'd3', kind: 'Deployment', name: 'web', health: 'Healthy' }
    const workloadUsage = {
      // The total includes a third Pod without a breakdown, so only 250m of the 300m has an owner.
      usage: {
        cpuMilli: 300,
        memBytes: 600 * 1024 * 1024,
        containers: [
          { name: 'app', cpuMilli: 200, memBytes: 400 * 1024 * 1024 },
          { name: 'sidecar', cpuMilli: 50, memBytes: 100 * 1024 * 1024 },
        ],
      },
      limits: { cpuMilli: 1000, memBytes: 1024 * 1024 * 1024 },
      podCount: 3,
      meteredPods: 3,
      pods: [
        { name: 'web-6d9f-aa', cpuMilli: 100, memBytes: 200 * 1024 * 1024 },
        { name: 'web-6d9f-bb', cpuMilli: 100, memBytes: 200 * 1024 * 1024 },
        { name: 'web-6d9f-cc', cpuMilli: 100, memBytes: 200 * 1024 * 1024 },
      ],
    }
    const { container } = render(() => <ResourceSummary node={dep} {...base} workloadUsage={workloadUsage} />)
    const segs = [...container.querySelectorAll('.metric-fill-stack')][0].querySelectorAll('.metric-seg')
    expect(segs.length).toBe(3)
    expect(segs[0].getAttribute('title')).toBe('app · 200m')
    expect(segs[1].getAttribute('title')).toBe('sidecar · 50m')
    expect(segs[2].getAttribute('title')).toBe('not yet attributed · 50m')
    const legend = [...container.querySelectorAll('.metric-legend-item')]
    expect(legend.map((l) => l.textContent)).toEqual(['app', 'sidecar', 'not yet attributed'])
    localStorage.removeItem('kd:workloadGaugeBy')
  })
  it('filters the workload gauge by replica and by container, regauging the summed ceiling', () => {
    localStorage.removeItem('kd:workloadGaugeBy')
    const dep: KNode = { id: 'd9', kind: 'Deployment', name: 'web', health: 'Healthy' }
    const workloadUsage = {
      usage: { cpuMilli: 300, containers: [{ name: 'app', cpuMilli: 250 }, { name: 'sidecar', cpuMilli: 50 }] },
      requests: { cpuMilli: 200 },
      limits: { cpuMilli: 600 },
      podCount: 2,
      meteredPods: 2,
      pods: [
        { name: 'web-aaaaa', cpuMilli: 200, reqCpu: 100, limCpu: 400 },
        { name: 'web-bbbbb', cpuMilli: 100, reqCpu: 100, limCpu: 200 },
      ],
      containerBounds: { app: { limCpu: 500 }, sidecar: { limCpu: 100 } },
    }
    const { container } = render(() => <ResourceSummary node={dep} {...base} workloadUsage={workloadUsage} />)
    const limVal = () =>
      [...container.querySelectorAll('.metric-row')]
        .find((r) => r.querySelector('.metric-sublabel')?.textContent === 'Lim')
        ?.querySelector('.metric-val')
        ?.textContent?.replace(/\s+/g, ' ')
        .trim()
    const click = (name: string) => fireEvent.click([...container.querySelectorAll('.metric-legend-item')].find((e) => e.textContent?.trim() === name)!)
    expect(limVal()).toBe('300m / 600m')
    click('…-bbbbb')
    expect(limVal()).toBe('200m / 400m')
    fireEvent.click([...container.querySelectorAll('.gauge-group-btn')].find((b) => /container/i.test(b.textContent ?? ''))!)
    expect(limVal()).toBe('300m / 600m')
    click('sidecar')
    expect(limVal()).toBe('250m / 500m')
    localStorage.removeItem('kd:workloadGaugeBy')
  })
  it('keeps replicas whose short names collide as separate legend items', () => {
    const db: KNode = { id: 'db', kind: 'Database', name: 'db', health: 'Healthy' }
    const workloadUsage = {
      usage: { cpuMilli: 300 },
      limits: { cpuMilli: 600 },
      podCount: 2,
      meteredPods: 2,
      pods: [
        { name: 'db-primary-0', cpuMilli: 200, limCpu: 400 },
        { name: 'db-replica-0', cpuMilli: 100, limCpu: 200 },
      ],
    }
    const { container } = render(() => <ResourceSummary node={db} {...base} workloadUsage={workloadUsage} />)
    const items = [...container.querySelectorAll('.metric-legend-item')] as HTMLElement[]
    expect(items.map((e) => e.textContent)).toEqual(['…-0', '…-0'])
    items[0].click()
    flush()
    expect(items.map((e) => e.classList.contains('legend-off'))).toEqual([true, false])
    expect(items[1].title).toContain('db-replica-0')
    expect(container.querySelector('.metric-val')?.textContent).toBe('100m / 200m')
  })
  it('caption notes partial metering when some replicas have no reading yet', () => {
    const dep: KNode = { id: 'd2', kind: 'StatefulSet', name: 'db', health: 'Healthy' }
    const workloadUsage = {
      usage: { cpuMilli: 100, memBytes: 200 * 1024 * 1024 },
      requests: { cpuMilli: 100 },
      podCount: 3,
      meteredPods: 2,
      pods: [
        { name: 'db-0', cpuMilli: 50, memBytes: 100 * 1024 * 1024 },
        { name: 'db-1', cpuMilli: 50, memBytes: 100 * 1024 * 1024 },
      ],
    }
    const { container } = render(() => <ResourceSummary node={dep} {...base} workloadUsage={workloadUsage} />)
    expect(container.querySelector('.metric-caption')?.textContent).toBe('summed across 2 of 3 pods')
  })
  it('gauges a Node by Cap + Alloc bars, both filled by node usage', () => {
    const node: KNode = {
      id: 'n1',
      kind: 'Node',
      name: 'ip-10-0-0-1',
      health: 'Healthy',
      allocatable: { cpuMilli: 3800, memBytes: 7 * 1024 * 1024 * 1024 },
      capacityRes: { cpuMilli: 4000, memBytes: 8 * 1024 * 1024 * 1024 },
    }
    // 3900m is under the capacity of 4000m, but above the allocatable 3800m.
    const { container } = render(() => (
      <ResourceSummary node={node} {...base} usage={{ cpuMilli: 3900, memBytes: 2 * 1024 * 1024 * 1024 }} />
    ))
    const rows = container.querySelectorAll('.pod-metrics .metric-row')
    expect(rows.length).toBe(4)
    expect([...rows].map((r) => r.querySelector('.metric-sublabel')?.textContent)).toEqual(['Cap', 'Alloc', 'Cap', 'Alloc'])
    expect(rows[0].textContent).toContain('3.9 / 4')
    expect(rows[0].querySelector('.metric-burst')).toBeNull()
    expect(rows[1].querySelector('.metric-burst')).toBeTruthy()
  })
})

describe('ResourceSummary service selector', () => {
  it('shows a Service pod selector so "no endpoints" has a visible cause', () => {
    const svc: KNode = {
      id: 's', kind: 'Service', name: 'web', health: 'Degraded',
      clusterIP: '10.0.0.1', selector: 'app=web, tier=frontend',
      endpoints: { ready: 0, total: 0 },
    }
    const { container } = render(() => <ResourceSummary node={svc} {...base} />)
    const chip = container.querySelector('.drawer-ports .port-addr.port-caution')
    expect(chip?.textContent).toContain('selector')
    expect(chip?.textContent).toContain('app=web, tier=frontend')
    expect(chip).toBeTruthy()
    expect(chip?.querySelector('.copy-btn')).toBeTruthy()
  })
  it('shows the selector without the caution tint when the Service has ready backends', () => {
    const svc: KNode = {
      id: 's2', kind: 'Service', name: 'web', health: 'Healthy',
      clusterIP: '10.0.0.2', selector: 'app=web', endpoints: { ready: 2, total: 2 },
    }
    const { container } = render(() => <ResourceSummary node={svc} {...base} />)
    expect(container.querySelector('.drawer-ports .port-caution')).toBeNull()
    expect(container.textContent).toContain('app=web')
  })
})

describe('ResourceSummary external address', () => {
  it('explains a pending LoadBalancer address (caution tint + why, no copy button)', () => {
    const svc: KNode = {
      id: 's3', kind: 'Service', name: 'lb', health: 'Healthy',
      clusterIP: '10.0.0.3', externalIP: 'pending',
    }
    const { container } = render(() => <ResourceSummary node={svc} {...base} />)
    const ext = container.querySelector('.port-ext')!
    expect(ext.classList.contains('port-caution')).toBe(true)
    expect(ext.getAttribute('title')).toContain('LoadBalancer')
    expect(ext.getAttribute('title')).toContain('pending forever')
    expect(ext.querySelector('.copy-btn')).toBeNull()
  })
  it('keeps a real external address plain and copyable', () => {
    const svc: KNode = {
      id: 's4', kind: 'Service', name: 'lb', health: 'Healthy',
      clusterIP: '10.0.0.4', externalIP: '203.0.113.7',
    }
    const { container } = render(() => <ResourceSummary node={svc} {...base} />)
    const ext = container.querySelector('.port-ext')!
    expect(ext.classList.contains('port-caution')).toBe(false)
    expect(ext.getAttribute('title')).toContain('External address')
    expect(ext.querySelector('.copy-btn')).toBeTruthy()
  })
  it('explains the "headless" address sentinel and offers no copy for it', () => {
    const headless: KNode = {
      id: 's5', kind: 'Service', name: 'hl', health: 'Healthy', clusterIP: 'headless',
    }
    const { container } = render(() => <ResourceSummary node={headless} {...base} />)
    const addr = container.querySelector('.drawer-ports .port-addr')!
    expect(addr.getAttribute('title')).toContain('Headless')
    expect(addr.querySelector('.copy-btn')).toBeNull()
  })
  it('titles a real cluster IP as the in-cluster service address, copyable', () => {
    const svc: KNode = {
      id: 's6', kind: 'Service', name: 'web', health: 'Healthy', clusterIP: '10.0.0.6',
    }
    const { container } = render(() => <ResourceSummary node={svc} {...base} />)
    const addr = container.querySelector('.drawer-ports .port-addr')!
    expect(addr.getAttribute('title')).toContain('Service address')
    expect(addr.querySelector('.copy-btn')).toBeTruthy()
  })
})

describe('ResourceSummary labels', () => {
  it('renders labels in a collapsed-by-default <details> (a Pod can carry 20+ operator-internal labels)', () => {
    const node: KNode = {
      id: 'p', kind: 'Pod', name: 'es-0', health: 'Healthy',
      labels: { 'app.kubernetes.io/name': 'es', 'node-data': 'true', 'node-master': 'true' },
    }
    const { container } = render(() => <ResourceSummary node={node} {...base} />)
    const details = container.querySelector('details.drawer-labels')
    expect(details).toBeTruthy()
    expect(details?.hasAttribute('open')).toBe(false)
    expect(details?.querySelector('summary')?.textContent).toBe('Labels · 3')
    expect(details?.querySelectorAll('.label-chip')).toHaveLength(3)
  })
})

describe('ResourceSummary data keys', () => {
  it('lists a ConfigMap\'s keys with the size split into a dim suffix', () => {
    const node: KNode = {
      id: 'cm', kind: 'ConfigMap', name: 'coredns', health: 'Healthy',
      dataKeys: ['Corefile · 600B', 'extra.conf · 12B'],
    }
    const { container } = render(() => <ResourceSummary node={node} {...base} />)
    const rows = [...container.querySelectorAll('.route-row.data-key')]
    expect(rows).toHaveLength(2)
    expect(rows[0].querySelector('.data-key-name')?.textContent).toBe('Corefile')
    expect(rows[0].querySelector('.data-key-size')?.textContent).toBe('600B')
  })

  it('leads a Secret with its type and never renders values', () => {
    const node: KNode = {
      id: 's', kind: 'Secret', name: 'tls', health: 'Healthy',
      secretType: 'kubernetes.io/tls', dataKeys: ['tls.crt · 1Ki', 'tls.key · 2Ki'],
    }
    const { container } = render(() => <ResourceSummary node={node} {...base} />)
    const typeRow = container.querySelector('.route-row.secret-type')
    expect(typeRow?.textContent).toContain('kubernetes.io/tls')
    expect(container.querySelectorAll('.route-row.data-key')).toHaveLength(2)
  })

  it('renders no data section for a kind without keys', () => {
    const node: KNode = { id: 'p', kind: 'Pod', name: 'web', health: 'Healthy' }
    const { container } = render(() => <ResourceSummary node={node} {...base} />)
    expect(container.querySelector('.data-key')).toBeNull()
    expect(container.querySelector('.secret-type')).toBeNull()
  })

  it('shows a DaemonSet\'s node selector, cautioned when nothing is scheduled (0/0)', () => {
    const node: KNode = {
      id: 'ds', kind: 'DaemonSet', name: 'gpu-agent', health: 'Healthy', status: '0/0',
      nodeSelector: 'gpu=true',
    }
    const { container } = render(() => <ResourceSummary node={node} {...base} />)
    const chip = [...container.querySelectorAll('.port-addr')].find((c) => c.textContent?.includes('node selector'))!
    expect(chip.textContent).toContain('gpu=true')
    expect(chip.classList.contains('port-caution')).toBe(true)
    const ok = render(() => (
      <ResourceSummary node={{ ...node, id: 'ds2', status: '3/3' }} {...base} />
    ))
    const okChip = [...ok.container.querySelectorAll('.port-addr')].find((c) => c.textContent?.includes('node selector'))!
    expect(okChip.classList.contains('port-caution')).toBe(false)
  })

  it('lists a ResourceQuota\'s used/hard rows with the same key/value split', () => {
    const node: KNode = {
      id: 'q', kind: 'ResourceQuota', name: 'tiny', health: 'Healthy',
      quotaUsage: ['requests.cpu · 50m / 100m', 'requests.memory · 0 / 128Mi'],
    }
    const { container } = render(() => <ResourceSummary node={node} {...base} />)
    const rows = [...container.querySelectorAll('.route-row.data-key')]
    expect(rows).toHaveLength(2)
    expect(rows[0].querySelector('.data-key-name')?.textContent).toBe('requests.cpu')
    expect(rows[0].querySelector('.data-key-size')?.textContent).toBe('50m / 100m')
  })
})

describe('ResourceSummary batch', () => {
  it('shows a CronJob\'s last-run time and active count', () => {
    const node: KNode = {
      id: 'cj', kind: 'CronJob', name: 'backup', health: 'Healthy', status: '0 2 * * *',
      lastRun: new Date(Date.now() - 3 * 3600_000).toISOString(), active: 1,
    }
    const { container } = render(() => <ResourceSummary node={node} {...base} />)
    const text = container.querySelector('.drawer-ports')?.textContent ?? ''
    expect(text).toContain('last run')
    expect(text).toContain('ago')
    expect(text).toContain('active')
    expect(container.querySelector('.port-failed')).toBeNull()
  })

  it('flags a Job\'s failed count with the degraded-coloured chip', () => {
    const node: KNode = { id: 'j', kind: 'Job', name: 'migrate', health: 'Degraded', status: '0/1', failed: 5 }
    const { container } = render(() => <ResourceSummary node={node} {...base} />)
    const failed = container.querySelector('.port-failed')
    expect(failed?.textContent).toContain('5')
    expect(failed?.querySelector('.addr-label')?.textContent).toBe('failed')
  })
})

describe('ResourceSummary Certificate', () => {
  it('shows what the cert covers, when it expires (future-relative), and who issues it', () => {
    const node: KNode = {
      id: 'c', kind: 'Certificate', name: 'shop-tls', health: 'Healthy',
      certNames: '*.shop.example.com', certIssuer: 'letsencrypt-prod',
      certExpiry: new Date(Date.now() + 84 * 86400_000).toISOString(),
    }
    const { container } = render(() => <ResourceSummary node={node} {...base} />)
    const text = container.querySelector('.drawer-ports')?.textContent ?? ''
    expect(text).toContain('*.shop.example.com')
    expect(text).toMatch(/in 8[34]d/) // the clock can tick past a day boundary
    expect(text).toContain('letsencrypt-prod')
  })

  it('omits the expiry chip until cert-manager issues the first certificate', () => {
    const node: KNode = { id: 'c2', kind: 'Certificate', name: 'pending-tls', health: 'Progressing', certNames: 'api.example.com' }
    const { container } = render(() => <ResourceSummary node={node} {...base} />)
    const text = container.querySelector('.drawer-ports')?.textContent ?? ''
    expect(text).toContain('api.example.com')
    expect(text).not.toContain('expires')
  })

  it('reads "expired … ago" with the caution tint for a past-notAfter (renewal-failed) cert', () => {
    const node: KNode = {
      id: 'c3', kind: 'Certificate', name: 'stale-tls', health: 'Degraded', certNames: 'old.example.com',
      certExpiry: new Date(Date.now() - 5 * 86400_000).toISOString(),
    }
    const { container } = render(() => <ResourceSummary node={node} {...base} />)
    const text = container.querySelector('.drawer-ports')?.textContent ?? ''
    expect(text).toContain('expired')
    expect(text).not.toContain('in 0s')
    expect(container.querySelector('.port-failed')).not.toBeNull()
  })
})

describe('ResourceSummary Issuer', () => {
  it('shows a ClusterIssuer\'s backing CA, with caution tint for untrusted ACME staging', () => {
    const prod: KNode = { id: 'i1', kind: 'ClusterIssuer', name: 'le-prod', health: 'Healthy', issuerConfig: "ACME · Let's Encrypt" }
    const { container, unmount } = render(() => <ResourceSummary node={prod} {...base} />)
    expect(container.querySelector('.drawer-ports')?.textContent).toContain("ACME · Let's Encrypt")
    expect(container.querySelector('.port-caution')).toBeNull()
    unmount()

    const staging: KNode = { id: 'i2', kind: 'Issuer', name: 'le-staging', health: 'Healthy', issuerConfig: "ACME · Let's Encrypt (staging — untrusted)" }
    const { container: c2 } = render(() => <ResourceSummary node={staging} {...base} />)
    expect(c2.querySelector('.port-caution')).not.toBeNull()
  })
})

describe('ResourceSummary PDB', () => {
  it('shows the policy and allowed disruptions', () => {
    const node: KNode = {
      id: 'pdb', kind: 'PodDisruptionBudget', name: 'web', health: 'Healthy',
      status: '3/2 healthy', pdbPolicy: 'min 2', disruptions: '1',
    }
    const { container } = render(() => <ResourceSummary node={node} {...base} />)
    const text = container.querySelector('.drawer-ports')?.textContent ?? ''
    expect(text).toContain('min 2')
    expect(text).toContain('can disrupt')
    expect(text).toContain('1')
    expect(container.querySelector('.port-caution')).toBeNull()
  })

  it('flags 0 allowed disruptions with the caution chip (a drain would block)', () => {
    const node: KNode = {
      id: 'pdb', kind: 'PodDisruptionBudget', name: 'tight', health: 'Healthy',
      pdbPolicy: 'max 0', disruptions: '0',
    }
    const { container } = render(() => <ResourceSummary node={node} {...base} />)
    const caution = container.querySelector('.port-caution')
    expect(caution?.querySelector('.addr-label')?.textContent).toBe('can disrupt')
    expect(caution?.textContent).toContain('0')
  })
})

describe('ResourceSummary HPA', () => {
  it('shows the driving metric as a labelled chip — why/when it scales', () => {
    const hpa: KNode = {
      id: 'h2', kind: 'HorizontalPodAutoscaler', name: 'web', health: 'Healthy',
      scaleReplicas: '3', scaleRange: '2–10', scaleMetrics: 'cpu 72% / 80%',
    }
    const { container } = render(() => <ResourceSummary node={hpa} {...base} />)
    const chips = [...container.querySelectorAll('.drawer-ports .port-addr')]
    const metric = chips.find((c) => c.textContent?.includes('metric'))
    expect(metric?.textContent).toContain('cpu 72% / 80%')
  })

  it('shows replica state and bounds as labelled chips', () => {
    const node: KNode = {
      id: 'hpa', kind: 'HorizontalPodAutoscaler', name: 'web', health: 'Healthy',
      scaleReplicas: '3 → 5', scaleRange: '2–10',
    }
    const { container } = render(() => <ResourceSummary node={node} {...base} />)
    const labels = [...container.querySelectorAll('.port-addr .addr-label')].map((e) => e.textContent)
    expect(labels).toEqual(expect.arrayContaining(['replicas', 'range']))
    const text = container.querySelector('.drawer-ports')?.textContent ?? ''
    expect(text).toContain('3 → 5')
    expect(text).toContain('2–10')
  })
})

describe('ResourceSummary ArgoCD Application', () => {
  it('shows the deploy destination and synced revision as labelled chips', () => {
    const app: KNode = {
      id: 'a', kind: 'Application', name: 'shop', health: 'Progressing',
      appDest: 'team-a', appRevision: '01234567',
    }
    const { container } = render(() => <ResourceSummary node={app} {...base} />)
    const chips = [...container.querySelectorAll('.drawer-ports .port-addr')]
    expect(chips.find((c) => c.textContent?.includes('dest'))?.textContent).toContain('team-a')
    const rev = chips.find((c) => c.textContent?.includes('rev'))
    expect(rev?.textContent).toContain('01234567')
    expect(rev?.querySelector('.copy-btn')).toBeTruthy()
  })
})

describe('ResourceSummary RBAC', () => {
  it('flags a wildcard-verb rule with an explicit tag + caution class, leaving bounded rules plain', () => {
    const node: KNode = {
      id: 'cr', kind: 'ClusterRole', name: 'admin', health: 'Healthy',
      rules: ['*.*: *', 'pods, pods/log: get, list, watch'],
    }
    const { container } = render(() => <ResourceSummary node={node} {...base} />)
    const rows = [...container.querySelectorAll('.route-row')]
    expect(rows[0].classList.contains('route-priv')).toBe(true)
    expect(rows[0].querySelector('.route-priv-tag')?.textContent).toBe('wildcard')
    expect(rows[1].classList.contains('route-priv')).toBe(false)
    expect(rows[1].querySelector('.route-priv-tag')).toBeNull()
  })
})

describe('ResourceSummary NetworkPolicy', () => {
  it('renders the target + per-direction summary lines', () => {
    const node: KNode = {
      id: 'np', kind: 'NetworkPolicy', name: 'api-a', health: 'Healthy',
      netpol: ['targets: app.kubernetes.io/name=api-a', 'Ingress: 1 rule'],
    }
    const { container } = render(() => <ResourceSummary node={node} {...base} />)
    const text = [...container.querySelectorAll('.route-row')].map((r) => r.textContent)
    expect(text).toContain('targets: app.kubernetes.io/name=api-a')
    expect(text).toContain('Ingress: 1 rule')
  })
})

describe('ResourceSummary Node', () => {
  it('surfaces scheduling taints with the caution chip — why pods will not land here', () => {
    const node: KNode = {
      id: 'n', kind: 'Node', name: 'ip-10-8-69-217', health: 'Healthy',
      taints: 'eks.amazonaws.com/compute-type=fargate:NoSchedule',
    }
    const { container } = render(() => <ResourceSummary node={node} {...base} />)
    const caution = container.querySelector('.port-caution')
    expect(caution?.querySelector('.addr-label')?.textContent).toBe('taints')
    expect(caution?.textContent).toContain('fargate:NoSchedule')
  })

  it('omits the taints chip for an untainted node', () => {
    const node: KNode = { id: 'n', kind: 'Node', name: 'worker-1', health: 'Healthy' }
    const { container } = render(() => <ResourceSummary node={node} {...base} />)
    expect(container.querySelector('.port-caution')).toBeNull()
  })
})

describe('ResourceSummary StorageClass', () => {
  it('shows reclaim, binding, and an expandable flag as policy chips (provisioner is the hero status)', () => {
    const node: KNode = {
      id: 'sc', kind: 'StorageClass', name: 'gp3', health: 'Healthy',
      provisioner: 'ebs.csi.aws.com', reclaimPolicy: 'Retain', volumeBinding: 'WaitForFirstConsumer', expandable: true,
    }
    const { container } = render(() => <ResourceSummary node={node} {...base} />)
    const text = container.querySelector('.drawer-ports')?.textContent ?? ''
    expect(text).not.toContain('ebs.csi.aws.com')
    expect(text).toContain('Retain')
    expect(text).toContain('WaitForFirstConsumer')
    expect([...container.querySelectorAll('.port-chip')].some((c) => c.textContent === 'expandable')).toBe(true)
  })

  it('omits the expandable flag when not allowed', () => {
    const node: KNode = { id: 'sc', kind: 'StorageClass', name: 'std', health: 'Healthy', provisioner: 'k8s.io/minikube-hostpath', reclaimPolicy: 'Delete' }
    const { container } = render(() => <ResourceSummary node={node} {...base} />)
    expect([...container.querySelectorAll('.port-chip')].some((c) => c.textContent === 'expandable')).toBe(false)
  })
})

describe('ResourceSummary storage', () => {
  it('shows a PVC\'s access modes and storage class as labelled chips', () => {
    const node: KNode = {
      id: 'pvc', kind: 'PersistentVolumeClaim', name: 'data', health: 'Healthy',
      status: 'Bound 10Gi', accessModes: 'RWO', storageClass: 'gp3',
    }
    const { container } = render(() => <ResourceSummary node={node} {...base} />)
    const labels = [...container.querySelectorAll('.port-addr .addr-label')].map((e) => e.textContent)
    expect(labels).toEqual(expect.arrayContaining(['access', 'class']))
    const text = container.querySelector('.drawer-ports')?.textContent ?? ''
    expect(text).toContain('RWO')
    expect(text).toContain('gp3')
  })
})

describe('isFloatingImageTag', () => {
  it('treats a digest reference as pinned', () => {
    expect(isFloatingImageTag('nginx@sha256:abc')).toBe(false)
    expect(isFloatingImageTag('registry.example.com/team/app:v1@sha256:def')).toBe(false)
  })

  it('treats a versioned tag as pinned', () => {
    expect(isFloatingImageTag('nginx:1.25')).toBe(false)
    expect(isFloatingImageTag('registry.example.com/team/app:v2.3.4')).toBe(false)
  })

  it('flags an image without any tag as floating (implicit :latest)', () => {
    expect(isFloatingImageTag('nginx')).toBe(true)
    expect(isFloatingImageTag('registry.example.com/team/app')).toBe(true)
  })

  it('flags well-known moving pointers as floating', () => {
    expect(isFloatingImageTag('nginx:latest')).toBe(true)
    expect(isFloatingImageTag('foo:stable')).toBe(true)
    expect(isFloatingImageTag('foo:main')).toBe(true)
    expect(isFloatingImageTag('foo:master')).toBe(true)
    expect(isFloatingImageTag('foo:edge')).toBe(true)
  })

  it('does not confuse a registry port for a missing tag', () => {
    expect(isFloatingImageTag('registry:5000/app:1.2.3')).toBe(false)
    expect(isFloatingImageTag('registry:5000/app')).toBe(true)
  })

  it('is case-insensitive on the floating tag itself', () => {
    expect(isFloatingImageTag('foo:LATEST')).toBe(true)
    expect(isFloatingImageTag('foo:Main')).toBe(true)
  })
})

describe('ImageRef digest display', () => {
  it('truncates a rendered sha256 digest to its first 8 hex chars', () => {
    const digest = 'a'.repeat(64)
    const img = `registry.example.com/team/app:v1@sha256:${digest}`
    const { container } = render(() => (
      <ResourceSummary node={{ id: 'p', kind: 'Pod', name: 'x', health: 'Healthy', images: [img] }} {...base} />
    ))
    expect(container.querySelector('.image-ref-tag')?.textContent).toBe('@sha256:aaaaaaaa…')
    expect(container.querySelector('.drawer-image')?.getAttribute('title')).toBe(img)
  })
  it('leaves plain tags untouched', () => {
    const { container } = render(() => (
      <ResourceSummary node={{ id: 'p', kind: 'Pod', name: 'x', health: 'Healthy', images: ['app:v2.3.4'] }} {...base} />
    ))
    expect(container.querySelector('.image-ref-tag')?.textContent).toBe(':v2.3.4')
  })
})

describe('parseImageRef', () => {
  it('splits a full ECR ref into dim prefix, repo name, and emphasised tag', () => {
    expect(parseImageRef('111122223333.dkr.ecr.us-west-2.amazonaws.com/argoproj/argoexec:v4.0.5')).toEqual({
      prefix: '111122223333.dkr.ecr.us-west-2.amazonaws.com/argoproj/',
      name: 'argoexec',
      tag: ':v4.0.5',
    })
  })

  it('keeps the whole digest as the emphasised part', () => {
    expect(parseImageRef('registry.example.com/team/app@sha256:abcdef')).toEqual({
      prefix: 'registry.example.com/team/',
      name: 'app',
      tag: '@sha256:abcdef',
    })
  })

  it('does not treat a registry port as the tag (port stays in the prefix)', () => {
    expect(parseImageRef('registry:5000/app:1.2.3')).toEqual({ prefix: 'registry:5000/', name: 'app', tag: ':1.2.3' })
  })

  it('a bare image has no prefix and an empty (implicit-latest) tag', () => {
    expect(parseImageRef('nginx')).toEqual({ prefix: '', name: 'nginx', tag: '' })
    expect(parseImageRef('nginx:1.25')).toEqual({ prefix: '', name: 'nginx', tag: ':1.25' })
  })
})
