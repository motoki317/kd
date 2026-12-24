import { fireEvent, cleanup, render } from '../testing'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { createSignal, createStore, flush, Loading, reconcile } from 'solid-js'
import DetailDrawer from './DetailDrawer'
import type { KNode } from '../types'

// Replaces the events and log streams. A test finds a stream by its URL and emits frames on it.
let eventSources: FakeEventSource[] = []
class FakeEventSource {
  url: string
  onerror: (() => void) | null = null
  listeners: Record<string, ((e: MessageEvent) => void)[]> = {}
  constructor(url: string) {
    this.url = url
    eventSources.push(this)
  }
  addEventListener(name: string, fn: (e: MessageEvent) => void) {
    ;(this.listeners[name] ||= []).push(fn)
  }
  emit(name: string, payload: unknown) {
    const ev = new MessageEvent(name, { data: JSON.stringify(payload) })
    for (const fn of this.listeners[name] ?? []) fn(ev)
    flush()
  }
  close() {}
}
const eventStream = () => eventSources.find((es) => es.url.includes('/events/stream'))!
const emitEvents = (list: unknown[]) => eventStream().emit('events', { events: list })

beforeEach(() => {
  eventSources = []
  vi.stubGlobal('EventSource', FakeEventSource)
  vi.stubGlobal('fetch', () =>
    Promise.resolve(new Response('kind: ConfigMap\nmetadata:\n  name: settings\n', { status: 200 })),
  )
})
afterEach(() => {
  cleanup()
  vi.unstubAllGlobals()
})

const configMap: KNode = {
  id: 'cm1',
  kind: 'ConfigMap',
  name: 'settings',
  namespace: 'shop',
  health: 'Healthy',
  // One hour more than 3 days, because the app clock starts slightly before this line.
  createdAt: new Date(Date.now() - (3 * 86400_000 + 3600_000)).toISOString(),
}

describe('DetailDrawer', () => {
  it('deleted: stays open on the last-known node with an explicit banner; absent otherwise', () => {
    const deleted = render(() => (
      <DetailDrawer ctx="test-ctx" node={configMap} deleted={true} onClose={() => {}} />
    ))
    const banner = deleted.container.querySelector('.drawer-deleted')
    expect(banner?.textContent).toContain('Deleted from the cluster')
    expect(banner?.getAttribute('aria-live')).toBe('polite')
    expect(deleted.container.querySelector('.drawer-name')?.textContent).toContain('settings')
    deleted.unmount()
    const live = render(() => (
      <DetailDrawer ctx="test-ctx" node={configMap} deleted={false} onClose={() => {}} />
    ))
    expect(live.container.querySelector('.drawer-deleted')).toBeNull()
  })

  it('renders immediately while the events stream has not delivered yet (no suspending read of the events feed)', async () => {
    // A read that waits for the events would suspend the outer <Loading> and hide the drawer.
    const { container } = render(() => (
      <Loading fallback={<div class="outer-fallback" />}>
        <DetailDrawer ctx="test-ctx" node={configMap} onClose={() => {}} />
      </Loading>
    ))
    await vi.waitFor(() => expect(container.querySelector('aside.drawer')).toBeTruthy())
    expect(container.querySelector('.outer-fallback')).toBeNull()
    expect(container.querySelector('.drawer-name')?.textContent).toContain('settings')
    expect(container.querySelector('.events-panel .drawer-loading')?.textContent).toContain('loading')
  })

  it('does not refetch when the node object identity churns but the resource is unchanged (flap fix)', async () => {
    // The capacity poll passes a new object for the same resource. If that changed the key, the drawer
    // would replay its slide-in on every poll.
    const manifestFetches: string[] = []
    vi.stubGlobal('fetch', (url: string) => {
      manifestFetches.push(url)
      return Promise.resolve(new Response('kind: ConfigMap\n', { status: 200 }))
    })
    const [node, setNode] = createSignal<KNode>(configMap)
    render(() => <DetailDrawer ctx="test-ctx" node={node()} onClose={() => {}} />)
    await vi.waitFor(() => expect(manifestFetches.length).toBeGreaterThanOrEqual(1))
    const initial = manifestFetches.length
    const streams = eventSources.length
    setNode({ ...configMap })
    flush()
    await new Promise((r) => setTimeout(r, 0))
    expect(manifestFetches.length).toBe(initial)
    expect(eventSources.length).toBe(streams)
    setNode({ ...configMap, id: 'cm2', name: 'other' })
    flush()
    await vi.waitFor(() => expect(manifestFetches.length).toBe(initial + 1))
    expect(eventSources.length).toBe(streams + 1)
  })

  it('shows Events/Manifest tabs (no Logs) for a non-loggable resource', () => {
    const { container } = render(() => <DetailDrawer ctx="test-ctx" node={configMap} onClose={() => {}} />)
    const tabs = [...container.querySelectorAll('.drawer-tabs button')].map((b) => b.textContent?.trim())
    expect(tabs).toEqual(['Events', 'Manifest'])
  })

  it('shows Logs if and only if the server marks the node loggable', () => {
    const enabled = render(() => (
      <DetailDrawer ctx="test-ctx" node={{ ...configMap, loggable: true }} onClose={() => {}} />
    ))
    expect([...enabled.container.querySelectorAll('.drawer-tabs button')].map((b) => b.textContent?.trim())).toContain('Logs')
    enabled.unmount()

    const pod: KNode = {
      id: 'pod-a', kind: 'Pod', name: 'pod-a', namespace: 'shop', health: 'Healthy', loggable: false,
    }
    const disabled = render(() => <DetailDrawer ctx="test-ctx" node={pod} onClose={() => {}} />)
    expect([...disabled.container.querySelectorAll('.drawer-tabs button')].map((b) => b.textContent?.trim())).not.toContain('Logs')
  })

  it('names the complementary landmark by the resource so it is identifiable in a landmark list', () => {
    const { container } = render(() => <DetailDrawer ctx="test-ctx" node={configMap} onClose={() => {}} />)
    const aside = container.querySelector('aside.drawer')!
    expect(aside.getAttribute('aria-label')).toBe('ConfigMap settings details')
  })

  it('exposes the tabs as a WAI-ARIA tablist with associated panels and roving tabindex', () => {
    const { container } = render(() => <DetailDrawer ctx="test-ctx" node={configMap} onClose={() => {}} />)
    const list = container.querySelector('.drawer-tabs')!
    expect(list.getAttribute('role')).toBe('tablist')
    const tabBtns = [...container.querySelectorAll('.drawer-tabs button')] as HTMLButtonElement[]
    expect(tabBtns.every((b) => b.getAttribute('role') === 'tab')).toBe(true)
    const manifest = tabBtns.find((b) => b.textContent?.trim() === 'Manifest')!
    const events = tabBtns.find((b) => b.textContent?.trim() === 'Events')!
    expect(manifest.getAttribute('aria-selected')).toBe('true')
    expect(events.getAttribute('aria-selected')).toBe('false')
    expect(manifest.tabIndex).toBe(0)
    expect(events.tabIndex).toBe(-1)
    const panel = container.querySelector(`#${manifest.getAttribute('aria-controls')}`)!
    expect(panel.getAttribute('role')).toBe('tabpanel')
    expect(panel.getAttribute('aria-labelledby')).toBe(manifest.id)
  })

  it('arrow keys move between tabs within the tablist (APG keyboard model)', () => {
    const { container } = render(() => <DetailDrawer ctx="test-ctx" node={configMap} onClose={() => {}} />)
    const list = container.querySelector('.drawer-tabs')!
    const active = () => container.querySelector('.drawer-tabs button.active')?.textContent?.trim()
    expect(active()).toBe('Manifest')
    list.dispatchEvent(new KeyboardEvent('keydown', { key: 'ArrowRight', bubbles: true }))
    flush()
    expect(active()).toBe('Events')
    list.dispatchEvent(new KeyboardEvent('keydown', { key: 'ArrowLeft', bubbles: true }))
    flush()
    expect(active()).toBe('Manifest')
    list.dispatchEvent(new KeyboardEvent('keydown', { key: 'Home', bubbles: true }))
    flush()
    expect(active()).toBe('Events')
    list.dispatchEvent(new KeyboardEvent('keydown', { key: 'End', bubbles: true }))
    flush()
    expect(active()).toBe('Manifest')
  })

  it('renders a back button only when canBack is true and routes its click to onBack', async () => {
    const { container, unmount } = render(() => (
      <DetailDrawer ctx="test-ctx" node={configMap} onClose={() => {}} />
    ))
    expect(container.querySelector('.drawer-back')).toBeFalsy()
    unmount()
    const onBack = vi.fn()
    const { container: c2 } = render(() => (
      <DetailDrawer ctx="test-ctx" node={configMap} onClose={() => {}} canBack={true} onBack={onBack} />
    ))
    const btn = c2.querySelector('.drawer-back') as HTMLButtonElement
    expect(btn).toBeTruthy()
    btn.click()
    flush()
    expect(onBack).toHaveBeenCalledOnce()
  })

  it('opens a loggable resource on the Logs tab on a fresh open', async () => {
    const pod: KNode = { id: 'p1', kind: 'Pod', name: 'web-abc', namespace: 'shop', health: 'Healthy', loggable: true, containers: ['web'] }
    const [node, setNode] = createSignal<KNode | null>(null)
    const { container } = render(() => (
      <DetailDrawer ctx="test-ctx" node={node()} onClose={() => {}} />
    ))
    expect(container.querySelector('.drawer-tabs')).toBeFalsy()
    setNode(pod)
    flush()
    await Promise.resolve()
    expect(container.querySelector('.drawer-tabs button.active')?.textContent?.trim()).toBe('Logs')
  })

  it('preserves the active tab when navigating between resources while open', async () => {
    const podA: KNode = { id: 'a', kind: 'Pod', name: 'a', namespace: 'shop', health: 'Healthy', loggable: true, containers: ['c'] }
    const podB: KNode = { id: 'b', kind: 'Pod', name: 'b', namespace: 'shop', health: 'Healthy', loggable: true, containers: ['c'] }
    const [node, setNode] = createSignal<KNode | null>(podA)
    const { container } = render(() => (
      <DetailDrawer ctx="test-ctx" node={node()} onClose={() => {}} />
    ))
    const active = () => container.querySelector('.drawer-tabs button.active')?.textContent?.trim()
    expect(active()).toBe('Logs')
    const manifestTab = [...container.querySelectorAll('.drawer-tabs button')].find((b) => b.textContent?.trim() === 'Manifest') as HTMLButtonElement
    manifestTab.click()
    flush()
    expect(active()).toBe('Manifest')
    setNode(podB)
    flush()
    await Promise.resolve()
    expect(active()).toBe('Manifest')
  })

  it('offers a left-edge resize handle only when resizing is wired and the panel is compact', () => {
    const bare = render(() => <DetailDrawer ctx="test-ctx" node={configMap} onClose={() => {}} />)
    expect(bare.container.querySelector('.drawer-resizer')).toBeNull()
    bare.unmount()

    const calls: { to: number[]; resets: number } = { to: [], resets: 0 }
    const { container } = render(() => (
      <DetailDrawer
        ctx="test-ctx"
        node={configMap}
        onClose={() => {}}
        resizeWidth={45}
        resizeMin={15}
        resizeMax={50}
        onResizeStart={() => {}}
        onResizeTo={(p) => calls.to.push(p)}
        onResizeReset={() => (calls.resets += 1)}
      />
    ))
    const handle = container.querySelector('.drawer-resizer') as HTMLElement
    expect(handle).toBeTruthy()
    expect(handle.getAttribute('role')).toBe('separator')
    expect(handle.getAttribute('aria-valuenow')).toBe('45')
    expect(handle.getAttribute('aria-valuemin')).toBe('15')
    expect(handle.getAttribute('aria-valuemax')).toBe('50')
    // ← widens, because the handle is on the left edge. Every key starts from the fixed prop 45.
    handle.dispatchEvent(new KeyboardEvent('keydown', { key: 'ArrowLeft', bubbles: true }))
    flush()
    handle.dispatchEvent(new KeyboardEvent('keydown', { key: 'ArrowRight', bubbles: true }))
    flush()
    handle.dispatchEvent(new KeyboardEvent('keydown', { key: 'Home', bubbles: true }))
    flush()
    handle.dispatchEvent(new KeyboardEvent('keydown', { key: 'End', bubbles: true }))
    flush()
    expect(calls.to).toEqual([46, 44, 15, 50])
    handle.dispatchEvent(new MouseEvent('dblclick', { bubbles: true }))
    flush()
    expect(calls.resets).toBe(1)
    ;(container.querySelector('.drawer-fullscreen') as HTMLButtonElement).click()
    flush()
    expect(container.querySelector('.drawer-resizer')).toBeNull()
  })

  it('renders labels as key/value chips, sorted by key', () => {
    const labeled: KNode = { ...configMap, labels: { tier: 'backend', app: 'shop' } }
    const { container } = render(() => <DetailDrawer ctx="test-ctx" node={labeled} onClose={() => {}} />)
    const keys = [...container.querySelectorAll('.label-chip .label-key')].map((e) => e.textContent)
    const vals = [...container.querySelectorAll('.label-chip .label-val')].map((e) => e.textContent)
    expect(keys).toEqual(['app', 'tier'])
    expect(vals).toEqual(['shop', 'backend'])
  })

  it('shows node capacity in the meta line when present', () => {
    const node: KNode = { id: 'n1', kind: 'Node', name: 'worker-1', health: 'Healthy', capacity: '8 vCPU · 16Gi · 110 pods' }
    const { container } = render(() => <DetailDrawer ctx="test-ctx" node={node} onClose={() => {}} />)
    expect(container.querySelector('.drawer-meta')?.textContent).toContain('8 vCPU · 16Gi · 110 pods')
  })

  it('echoes the card status string under the name, health-coloured for a troubled resource', () => {
    const es: KNode = { id: 'es1', kind: 'Elasticsearch', name: 'shop', namespace: 'shop', health: 'Progressing', status: 'Ready · yellow' }
    const { container } = render(() => <DetailDrawer ctx="test-ctx" node={es} onClose={() => {}} />)
    const s = container.querySelector('.drawer-status') as HTMLElement
    expect(s).toBeTruthy()
    expect(s.textContent).toBe('Ready · yellow')
    expect(s.style.color).toBe('var(--progressing-text)')
  })

  it('keeps a Healthy status quiet (dim, not green) so the eye lands on trouble', () => {
    const pod: KNode = { id: 'p1', kind: 'Pod', name: 'web', namespace: 'shop', health: 'Healthy', status: 'Running' }
    const { container } = render(() => <DetailDrawer ctx="test-ctx" node={pod} onClose={() => {}} />)
    const s = container.querySelector('.drawer-status') as HTMLElement
    expect(s.textContent).toBe('Running')
    expect(s.style.color).toBe('var(--text-dim)')
  })

  it('omits the status line when a resource has no status (e.g. a ConfigMap)', () => {
    const { container } = render(() => <DetailDrawer ctx="test-ctx" node={configMap} onClose={() => {}} />)
    expect(container.querySelector('.drawer-status')).toBeNull()
  })

  it('surfaces an unhealthy resource’s failure message, full text in the title for hover', () => {
    const msg = '0/3 nodes are available: 3 Insufficient cpu.'
    const pod: KNode = { id: 'p1', kind: 'Pod', name: 'web', namespace: 'shop', health: 'Progressing', status: 'Unschedulable', message: msg }
    const { container } = render(() => <DetailDrawer ctx="test-ctx" node={pod} onClose={() => {}} />)
    const m = container.querySelector('.drawer-message') as HTMLElement
    expect(m).toBeTruthy()
    expect(m.textContent).toBe(msg)
    expect(m.getAttribute('title')).toBe(msg)
  })

  it('omits the message block when a resource has none (the healthy/common case)', () => {
    const { container } = render(() => <DetailDrawer ctx="test-ctx" node={configMap} onClose={() => {}} />)
    expect(container.querySelector('.drawer-message')).toBeNull()
  })

  it('offers a copy-name button in the header (title also documents Shift+click for Kind/name)', () => {
    const { container } = render(() => <DetailDrawer ctx="test-ctx" node={configMap} onClose={() => {}} />)
    const btn = container.querySelector('.drawer-name .copy-btn') as HTMLButtonElement
    expect(btn).toBeTruthy()
    expect(btn.getAttribute('title')).toMatch(/^Copy name/)
    expect(btn.getAttribute('title')).toMatch(/Shift\+click for Kind\/name/)
  })

  it('label chip click copies key=value; Shift+click copies value only', async () => {
    const writes: string[] = []
    Object.defineProperty(navigator, 'clipboard', {
      configurable: true,
      value: { writeText: (s: string) => { writes.push(s); return Promise.resolve() } },
    })
    const labeled: KNode = { ...configMap, labels: { app: 'shop', version: 'v1.2.3' } }
    const { container } = render(() => (
      <DetailDrawer ctx="test-ctx" node={labeled} onClose={() => {}} />
    ))
    const chips = [...container.querySelectorAll('.label-chip')] as HTMLButtonElement[]
    expect(chips.length).toBe(2)
    chips[0].click()
    flush()
    await Promise.resolve()
    await Promise.resolve()
    expect(writes).toEqual(['app=shop'])
    chips[1].dispatchEvent(new MouseEvent('click', { bubbles: true, shiftKey: true }))
    flush()
    await Promise.resolve()
    await Promise.resolve()
    expect(writes).toEqual(['app=shop', 'v1.2.3'])
  })

  it('share button copies window.location.href to the clipboard', async () => {
    const writes: string[] = []
    Object.defineProperty(navigator, 'clipboard', {
      configurable: true,
      value: { writeText: (s: string) => { writes.push(s); return Promise.resolve() } },
    })
    const { getByTitle } = render(() => (
      <DetailDrawer ctx="test-ctx" node={configMap} onClose={() => {}} />
    ))
    const btn = getByTitle('Copy share link') as HTMLButtonElement
    btn.click()
    flush()
    // One microtask for writeText, and one for the code after `await`.
    await Promise.resolve()
    await Promise.resolve()
    expect(writes).toEqual([window.location.href])
    expect(btn.classList.contains('copied')).toBe(true)
  })

  it('renders per-container status rows with names and states', () => {
    const pod: KNode = {
      ...configMap,
      kind: 'Pod',
      containerStatuses: [
        { name: 'app', ready: true, state: 'Running' },
        { name: 'sidecar', ready: false, restarts: 4, state: 'Waiting: CrashLoopBackOff' },
      ],
    }
    const { container } = render(() => <DetailDrawer ctx="test-ctx" node={pod} onClose={() => {}} />)
    const names = [...container.querySelectorAll('.container-card .container-name')].map((e) => e.textContent)
    const states = [...container.querySelectorAll('.container-card .container-state')].map((e) => e.textContent)
    expect(names).toEqual(['app', 'sidecar'])
    expect(states).toEqual(['Running', 'Waiting: CrashLoopBackOff'])
    expect(container.querySelector('.container-restarts')?.textContent).toContain('4')
  })

  it('surfaces a restarted container\'s last-termination reason inline (why it restarted)', () => {
    const pod: KNode = {
      ...configMap,
      kind: 'Pod',
      containerStatuses: [
        { name: 'app', ready: true, restarts: 1, state: 'Running', lastTerminated: 'OOMKilled (exit 137)' },
        { name: 'sidecar', ready: true, state: 'Running' },
      ],
    }
    const { container } = render(() => <DetailDrawer ctx="test-ctx" node={pod} onClose={() => {}} />)
    const lines = [...container.querySelectorAll('.container-last-terminated')].map((e) => e.textContent?.trim())
    expect(lines).toHaveLength(1)
    expect(lines[0]).toBe('last exit: OOMKilled (exit 137)')
  })

  it('explains the CrashLoopBackOff + clean-exit contradiction in words', () => {
    const pod: KNode = {
      ...configMap,
      kind: 'Pod',
      containerStatuses: [
        { name: 'main', ready: false, restarts: 3, state: 'Waiting: CrashLoopBackOff', lastTerminated: 'Completed' },
      ],
    }
    const { container } = render(() => <DetailDrawer ctx="test-ctx" node={pod} onClose={() => {}} />)
    const line = container.querySelector('.container-last-terminated')?.textContent
    expect(line).toContain('run one-shot work as a Job')
  })

  it('init containers come before main containers', () => {
    const pod: KNode = {
      ...configMap,
      kind: 'Pod',
      containerStatuses: [
        { name: 'app', ready: true, state: 'Running' },
        { name: 'wait-for-db', ready: true, state: 'Terminated: Completed', init: true },
        { name: 'sidecar', ready: true, state: 'Running' },
        { name: 'migrate', ready: true, state: 'Terminated: Completed', init: true },
      ],
    }
    const { container } = render(() => <DetailDrawer ctx="test-ctx" node={pod} onClose={() => {}} />)
    const names = [...container.querySelectorAll('.container-card .container-name')].map((e) => e.textContent)
    expect(names).toEqual(['wait-for-db', 'migrate', 'app', 'sidecar'])
    const groups = [...container.querySelectorAll('.container-group-head')].map((e) => e.textContent)
    expect(groups[0]).toContain('Init containers')
    expect(groups[1]).toContain('App containers')
  })

  it('updates the cards and log picker when an ephemeral container joins the selected pod', () => {
    const [node, setNode] = createStore<KNode>({
      id: 'pod-1', kind: 'Pod', name: 'web-1', namespace: 'shop', health: 'Healthy', loggable: true,
      containers: ['app'], containerStatuses: [{ name: 'app', ready: true, state: 'Running' }],
    })
    const { container } = render(() => <DetailDrawer ctx="test-ctx" node={node} onClose={() => {}} />)
    expect(container.querySelector('.logs-container')).toBeNull()
    const drawer = container.querySelector('aside.drawer')
    const logStreams = () => eventSources.filter((es) => es.url.includes('/log/stream'))
    expect(logStreams()).toHaveLength(1)
    const stream = logStreams()[0]
    expect(new URL(stream.url, window.location.origin).searchParams.get('container')).toBe('app')
    setNode(reconcile({ ...node, ephemeralContainers: ['debugger'] }))
    flush()
    const select = container.querySelector('.logs-container') as HTMLSelectElement
    expect([...select.querySelectorAll('optgroup')].map((g) => g.label)).toEqual(['App containers', 'Ephemeral containers'])
    expect([...select.querySelectorAll('option')].map((o) => o.value)).toEqual(['__all__', 'app', 'debugger'])
    expect(select.value).toBe('app')
    expect(logStreams()).toEqual([stream])
    setNode(reconcile({
      ...node,
      containerStatuses: [
        ...node.containerStatuses!,
        { name: 'debugger', ready: false, state: 'Running', ephemeral: true, image: 'example/debug:v1' },
      ],
    }))
    flush()
    expect([...container.querySelectorAll('.container-group-head')].map((g) => g.firstChild?.textContent)).toEqual([
      'App containers', 'Ephemeral containers',
    ])
    expect(container.querySelector('.container-card.not-ready')).toBeNull()
    expect(container.querySelector('aside.drawer')).toBe(drawer)
    expect(select.value).toBe('app')
    expect(logStreams()).toEqual([stream])
  })

  it('renders each workload image (no per-container runtime to pair with)', () => {
    const workload: KNode = { ...configMap, kind: 'Deployment', images: ['nginx:1.25', 'envoy:1.29'] }
    const { container } = render(() => <DetailDrawer ctx="test-ctx" node={workload} onClose={() => {}} />)
    const imgs = [...container.querySelectorAll('.drawer-image code')].map((e) => e.textContent)
    expect(imgs).toEqual(['nginx:1.25', 'envoy:1.29'])
  })

  it('pairs each pod container with its own image and drops the separate image list', () => {
    const pod: KNode = {
      ...configMap,
      kind: 'Pod',
      images: ['app:1.2', 'envoy:1.29'],
      containerStatuses: [
        { name: 'app', ready: true, state: 'Running', image: 'app:1.2' },
        { name: 'proxy', ready: true, state: 'Running', image: 'envoy:1.29' },
      ],
    }
    const { container } = render(() => <DetailDrawer ctx="test-ctx" node={pod} onClose={() => {}} />)
    expect(container.querySelector('.drawer-images')).toBeNull()
    const cards = [...container.querySelectorAll('.container-card')]
    expect(cards.map((c) => c.querySelector('.container-name')?.textContent)).toEqual(['app', 'proxy'])
    expect(cards.map((c) => c.querySelector('.container-image code')?.textContent)).toEqual(['app:1.2', 'envoy:1.29'])
  })

  it('omits the labels section when there are none', () => {
    const { container } = render(() => <DetailDrawer ctx="test-ctx" node={configMap} onClose={() => {}} />)
    expect(container.querySelector('.drawer-labels')).toBeNull()
  })

  it("shows a load error (not 'no events') when the events stream drops, without crashing", async () => {
    const { container, findByText } = render(() => (
      <DetailDrawer ctx="test-ctx" node={configMap} onClose={() => {}} />
    ))
    eventStream().onerror?.()
    flush()
    await findByText("Couldn't load events.")
    expect(container.querySelector('.drawer')).toBeTruthy()
  })

  it('a 403 names itself in the Manifest tab — access denied, not a generic load failure', async () => {
    vi.stubGlobal('fetch', () => Promise.resolve(new Response('forbidden', { status: 403 })))
    const { findByText } = render(() => (
      <DetailDrawer ctx="test-ctx" node={configMap} onClose={() => {}} />
    ))
    await findByText("Access denied — your kd role can't read this manifest.")
  })

  it('explains the ~1h event TTL under an empty events list (not just "No recent events")', async () => {
    const { container, findByText } = render(() => (
      <DetailDrawer ctx="test-ctx" node={configMap} onClose={() => {}} />
    ))
    emitEvents([])
    await findByText('No recent events.')
    const hint = container.querySelector('.events-empty-hint')
    expect(hint?.textContent).toContain('about an hour')
  })

  it('glosses a coalesced event\'s ×N count in plain words on hover', async () => {
    const { container, findByText } = render(() => (
      <DetailDrawer ctx="test-ctx" node={configMap} onClose={() => {}} />
    ))
    emitEvents([{ type: 'Warning', reason: 'BackOff', message: 'restarting failed container', count: 7, last: new Date().toISOString() }])
    await findByText('BackOff')
    const count = container.querySelector('.event-count')
    expect(count?.textContent).toBe('×7')
    expect(count?.getAttribute('title')).toContain('Happened 7 times')
  })

  it('shows "unavailable" when the manifest fetch fails, without crashing', async () => {
    vi.stubGlobal('fetch', (url: string) =>
      Promise.resolve(
        url.includes('/events')
          ? new Response(JSON.stringify({ events: [] }), { status: 200 })
          : new Response('nope', { status: 500 }),
      ),
    )
    const { container, findByText } = render(() => (
      <DetailDrawer ctx="test-ctx" node={configMap} onClose={() => {}} />
    ))
    await findByText('unavailable')
    expect(container.querySelector('.drawer')).toBeTruthy()
  })

  it('requests a cluster-scoped resource under the __cluster__ namespace, not an empty one', async () => {
    // The server cannot route an empty {ns} segment.
    const urls: string[] = []
    vi.stubGlobal('fetch', (url: string) => {
      urls.push(url)
      return Promise.resolve(new Response('kind: Node\n', { status: 200 }))
    })
    const node: KNode = { id: 'n1', kind: 'Node', name: 'worker-1', namespace: '', health: 'Healthy' }
    render(() => <DetailDrawer ctx="test-ctx" node={node} onClose={() => {}} />)
    await vi.waitFor(() => expect(urls.some((u) => u.includes('/resources/Node/worker-1'))).toBe(true))
    expect(urls.every((u) => !u.includes('/namespaces//'))).toBe(true)
    expect(urls.some((u) => u.includes('/namespaces/__cluster__/resources/Node/worker-1'))).toBe(true)
    expect(eventStream().url).toContain('/namespaces/__cluster__/resources/Node/worker-1/events/stream')
  })

  it('keeps the active tab across selections when the new resource has it', () => {
    const podA: KNode = { id: 'pa', kind: 'Pod', name: 'pod-a', namespace: 'shop', health: 'Healthy' }
    const podB: KNode = { id: 'pb', kind: 'Pod', name: 'pod-b', namespace: 'shop', health: 'Healthy' }
    const [node, setNode] = createSignal<KNode>(podA)
    const { container } = render(() => <DetailDrawer ctx="test-ctx" node={node()} onClose={() => {}} />)
    const tabBtn = (label: string) =>
      [...container.querySelectorAll('.drawer-tabs button')].find((b) => b.textContent?.trim().startsWith(label)) as HTMLButtonElement
    const activeTab = () => container.querySelector('.drawer-tabs button.active')?.textContent?.trim()

    tabBtn('Events').click()
    flush()
    expect(activeTab()).toBe('Events')
    setNode(podB)
    expect(activeTab()).toBe('Events')
  })

  it('falls back to the default tab when the new resource lacks the current one', () => {
    const pod: KNode = { id: 'pa', kind: 'Pod', name: 'pod-a', namespace: 'shop', health: 'Healthy', loggable: true }
    const [node, setNode] = createSignal<KNode>(pod)
    const { container } = render(() => <DetailDrawer ctx="test-ctx" node={node()} onClose={() => {}} />)
    const activeTab = () => container.querySelector('.drawer-tabs button.active')?.textContent?.trim()
    expect(activeTab()).toBe('Logs')
    setNode(configMap)
    flush()
    expect(activeTab()).toBe('Manifest')
  })

  it('reconciles Logs availability for the same node without switching back when it returns', async () => {
    const available: KNode = {
      id: 'resource-a', kind: 'PipelineRun', name: 'build-a', namespace: 'team-a', health: 'Healthy', loggable: true,
    }
    const [node, setNode] = createStore<KNode>(available)
    const { container } = render(() => <DetailDrawer ctx="test-ctx" node={node} onClose={() => {}} />)
    const activeTab = () => container.querySelector('.drawer-tabs button.active')?.textContent?.trim()

    expect(activeTab()).toBe('Logs')
    const logsTab = [...container.querySelectorAll('.drawer-tabs button')].find((b) => b.textContent?.trim() === 'Logs') as HTMLButtonElement
    logsTab.focus()
    expect(document.activeElement).toBe(logsTab)
    setNode((n) => { n.loggable = false })
    flush()
    expect(activeTab()).toBe('Manifest')
    const manifestTab = [...container.querySelectorAll('.drawer-tabs button')].find((b) => b.textContent?.trim() === 'Manifest') as HTMLButtonElement
    // The focus moves only after Solid removes the Logs tab.
    await vi.waitFor(() => expect(document.activeElement).toBe(manifestTab))

    setNode((n) => { n.loggable = true })
    flush()
    await Promise.resolve()
    expect(activeTab()).toBe('Manifest')
  })

  it('renders an age in the meta line', () => {
    const { container } = render(() => (
      <DetailDrawer ctx="test-ctx" node={configMap} onClose={() => {}} />
    ))
    expect(container.querySelector('.drawer-age')?.textContent).toContain('3d')
  })

  it('expands to full screen from the tab bar on any tab, not just Logs', () => {
    const { container } = render(() => (
      <DetailDrawer ctx="test-ctx" node={configMap} onClose={() => {}} />
    ))
    const drawer = container.querySelector('.drawer')!
    const toggle = container.querySelector('.drawer-fullscreen') as HTMLButtonElement
    expect(toggle).toBeTruthy()
    expect(toggle.closest('.drawer-tabbar')).toBeTruthy()
    expect(toggle.closest('[role="tabpanel"]')).toBeNull()
    expect(toggle.closest('[role="tablist"]')).toBeNull()
    expect(drawer.classList.contains('expanded')).toBe(false)
    expect(toggle.getAttribute('aria-pressed')).toBe('false')
    expect(toggle.textContent).toContain('full screen')
    toggle.click()
    flush()
    expect(drawer.classList.contains('expanded')).toBe(true)
    expect(toggle.getAttribute('aria-pressed')).toBe('true')
    expect(toggle.textContent).toContain('restore')
    toggle.click()
    flush()
    expect(drawer.classList.contains('expanded')).toBe(false)
  })

  it('host meta is a click-to-jump button that requests the Node by name when onGoToNode is provided', () => {
    const pod: KNode = { ...configMap, kind: 'Pod', host: 'worker-1' }
    const visited: string[] = []
    const { container } = render(() => (
      <DetailDrawer ctx="test-ctx" node={pod} onGoToNode={(host) => visited.push(host)} onClose={() => {}} />
    ))
    const host = container.querySelector('button.drawer-host') as HTMLButtonElement | null
    expect(host).toBeTruthy()
    host!.click()
    flush()
    expect(visited).toEqual(['worker-1'])
  })

  it('host meta is a static span when onGoToNode is omitted (no nav available)', () => {
    const pod: KNode = { ...configMap, kind: 'Pod', host: 'worker-1' }
    const { container } = render(() => <DetailDrawer ctx="test-ctx" node={pod} onClose={() => {}} />)
    expect(container.querySelector('button.drawer-host')).toBeNull()
    expect(container.querySelector('.drawer-meta')?.textContent).toContain('on worker-1')
  })

  it('events list offers a warnings-only toggle when there is a mix to filter', async () => {
    const { container, findByText } = render(() => (
      <DetailDrawer ctx="test-ctx" node={configMap} onClose={() => {}} />
    ))
    emitEvents([
      { type: 'Normal', reason: 'Pulled', message: 'image pulled', count: 1, last: new Date().toISOString() },
      { type: 'Normal', reason: 'Created', message: 'container created', count: 1, last: new Date().toISOString() },
      { type: 'Warning', reason: 'BackOff', message: 'crash-looping', count: 3, last: new Date().toISOString() },
    ])
    ;[...container.querySelectorAll('.drawer-tabs button')].find((b) => b.textContent?.includes('Events'))!.dispatchEvent(new MouseEvent('click', { bubbles: true }))
    await findByText('Pulled')
    expect(container.querySelectorAll('.event-item').length).toBe(3)
    const chip = container.querySelector('.events-filter-chip') as HTMLButtonElement
    expect(chip).toBeTruthy()
    chip.click()
    flush()
    expect(container.querySelectorAll('.event-item').length).toBe(1)
    expect(container.querySelector('.event-reason')?.textContent).toBe('BackOff')
  })

  it('Alt-click copies an event as "Reason: message" with the green flash (log-line idiom)', async () => {
    const writeText = vi.fn(() => Promise.resolve())
    vi.stubGlobal('navigator', { ...navigator, clipboard: { writeText } })
    const { container, findByText } = render(() => (
      <DetailDrawer ctx="test-ctx" node={configMap} onClose={() => {}} />
    ))
    emitEvents([{ type: 'Warning', reason: 'BackOff', message: 'crash-looping', count: 3, last: new Date().toISOString() }])
    ;[...container.querySelectorAll('.drawer-tabs button')].find((b) => b.textContent?.includes('Events'))!.dispatchEvent(new MouseEvent('click', { bubbles: true }))
    await findByText('BackOff')
    const item = container.querySelector('.event-item') as HTMLElement
    expect(item.title).toContain('Alt-click')
    item.dispatchEvent(new MouseEvent('click', { bubbles: true }))
    flush()
    expect(writeText).not.toHaveBeenCalled()
    item.dispatchEvent(new MouseEvent('click', { bubbles: true, altKey: true }))
    flush()
    expect(writeText).toHaveBeenCalledWith('BackOff: crash-looping')
    await Promise.resolve() // the class is added in .then
    expect(item.classList.contains('copied')).toBe(true)
  })

  it('omits the warnings-only chip when all events are the same type', async () => {
    const { container, findByText } = render(() => (
      <DetailDrawer ctx="test-ctx" node={configMap} onClose={() => {}} />
    ))
    emitEvents([
      { type: 'Normal', reason: 'Pulled', message: 'image pulled', count: 1, last: new Date().toISOString() },
      { type: 'Normal', reason: 'Created', message: 'container created', count: 1, last: new Date().toISOString() },
    ])
    ;[...container.querySelectorAll('.drawer-tabs button')].find((b) => b.textContent?.includes('Events'))!.dispatchEvent(new MouseEvent('click', { bubbles: true }))
    await findByText('Pulled')
    expect(container.querySelector('.events-filter-chip')).toBeNull()
  })

  it('manifest find highlights matches and shows a count', async () => {
    const yaml = 'kind: ConfigMap\ndata:\n  feature: true\n  feature_flag: enabled\n'
    vi.stubGlobal('fetch', (url: string) =>
      Promise.resolve(
        url.includes('/events')
          ? new Response(JSON.stringify({ events: [] }), { status: 200 })
          : new Response(yaml, { status: 200 }),
      ),
    )
    const { container, findByPlaceholderText, findByText } = render(() => (
      <DetailDrawer ctx="test-ctx" node={configMap} onClose={() => {}} />
    ))
    // The find counts matches only in a loaded manifest.
    await findByText((_t, el) => !!el?.classList.contains('manifest') && (el?.textContent ?? '').includes('feature_flag'))
    // jsdom has no scrollIntoView.
    const scrollSpy = vi.fn()
    Element.prototype.scrollIntoView = scrollSpy
    const find = (await findByPlaceholderText(/find in manifest/)) as HTMLInputElement
    find.value = 'feature'
    find.dispatchEvent(new Event('input', { bubbles: true }))
    flush()
    expect(container.querySelectorAll('.manifest-match').length).toBe(2)
    expect(container.querySelector('.manifest-find-count')?.textContent).toMatch(/1\/2/)
    await Promise.resolve()
    expect(scrollSpy).toHaveBeenCalled()
    expect((scrollSpy.mock.instances[0] as HTMLElement).classList.contains('current')).toBe(true)
  })

  it('restores focus to the resource search when the drawer closes with focus inside it', async () => {
    // The drawer returns the focus to this field.
    const searchWrap = document.createElement('div')
    searchWrap.className = 'topology-search'
    const searchInput = document.createElement('input')
    searchWrap.appendChild(searchInput)
    document.body.appendChild(searchWrap)
    try {
      const [node, setNode] = createSignal<KNode | null>(configMap)
      const { container } = render(() => (
        <DetailDrawer ctx="test-ctx" node={node()} onClose={() => {}} />
      ))
      const closeBtn = container.querySelector('.drawer-close') as HTMLButtonElement
      closeBtn.focus()
      expect(container.querySelector('.drawer')!.contains(document.activeElement)).toBe(true)
      setNode(null)
      flush()
      await Promise.resolve()
      expect(document.activeElement).toBe(searchInput)
    } finally {
      searchWrap.remove()
    }
  })

  it('does NOT steal focus to the search when the drawer closes with focus outside it', async () => {
    const searchWrap = document.createElement('div')
    searchWrap.className = 'topology-search'
    const searchInput = document.createElement('input')
    searchWrap.appendChild(searchInput)
    document.body.appendChild(searchWrap)
    const elsewhere = document.createElement('button')
    document.body.appendChild(elsewhere)
    try {
      const [node, setNode] = createSignal<KNode | null>(configMap)
      render(() => <DetailDrawer ctx="test-ctx" node={node()} onClose={() => {}} />)
      elsewhere.focus()
      setNode(null)
      flush()
      await Promise.resolve()
      expect(document.activeElement).toBe(elsewhere)
    } finally {
      searchWrap.remove()
      elsewhere.remove()
    }
  })

  it('manifest find restarts at the first match when the format changes', async () => {
    const text = { yaml: 'app: a\napp: b\napp: c\n', json: '{"app": "a"}' }
    vi.stubGlobal('fetch', (url: string) =>
      Promise.resolve(new Response(url.includes('format=json') ? text.json : text.yaml, { status: 200 })),
    )
    Element.prototype.scrollIntoView = vi.fn()
    const { container } = render(() => <DetailDrawer ctx="test-ctx" node={configMap} onClose={() => {}} />)
    const manifest = () => container.querySelector('pre.manifest')?.textContent ?? ''
    await vi.waitFor(() => expect(manifest()).toContain('app: c'))
    const find = container.querySelector('.manifest-find') as HTMLInputElement
    find.value = 'app'
    find.dispatchEvent(new Event('input', { bubbles: true }))
    flush()
    for (let i = 0; i < 2; i++) {
      find.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', bubbles: true }))
      flush()
    }
    const count = () => container.querySelector('.manifest-find-count')?.textContent
    expect(count()).toBe('3/3')
    ;[...container.querySelectorAll<HTMLButtonElement>('.manifest-format button')].find((b) => b.textContent === 'JSON')!.click()
    await vi.waitFor(() => expect(manifest()).toContain('{"app"'))
    expect(count()).toBe('1/1')
    expect(container.querySelectorAll('.manifest-match.current')).toHaveLength(1)
  })

  it('keeps the match count and disables Copy while the other format loads', async () => {
    let answerJson = (_: Response) => {}
    vi.stubGlobal('fetch', (url: string) =>
      url.includes('format=json')
        ? new Promise<Response>((resolve) => (answerJson = resolve))
        : Promise.resolve(new Response('app: a\napp: b\n', { status: 200 })),
    )
    Element.prototype.scrollIntoView = vi.fn()
    const { container, getByLabelText, getByText } = render(() => <DetailDrawer ctx="test-ctx" node={configMap} onClose={() => {}} />)
    await vi.waitFor(() => expect(container.querySelector('pre.manifest')?.textContent).toContain('app: b'))
    fireEvent.input(getByLabelText('Find in manifest'), { target: { value: 'app' } })
    const count = () => container.querySelector('.manifest-find-count')?.textContent
    const copy = getByLabelText('Copy manifest') as HTMLButtonElement
    expect([count(), copy.disabled]).toEqual(['1/2', false])

    fireEvent.click(getByText('JSON'))
    expect(container.querySelector('pre.manifest')).toBeNull()
    expect([count(), copy.disabled]).toEqual(['1/2', true])

    answerJson(new Response('{"app": "a"}', { status: 200 }))
    await vi.waitFor(() => expect([count(), copy.disabled]).toEqual(['1/1', false]))
  })

  it('folding a manifest field hides its body and keeps the highlighted spans', async () => {
    const { container } = render(() => <DetailDrawer ctx="test-ctx" node={configMap} onClose={() => {}} />)
    await vi.waitFor(() => expect(container.querySelector('pre.manifest')?.textContent).toContain('name: settings'))
    const spans = () => [...container.querySelectorAll('.mf-line-content span')]
    const rows = () => [...container.querySelectorAll('.mf-row')]
    const before = spans()
    expect(before.length).toBeGreaterThan(0)
    const fold = rows()[1].querySelector('.mf-fold') as HTMLButtonElement // metadata:
    fold.click()
    flush()
    expect(rows().map((r) => r.classList.contains('mf-hidden'))).toEqual([false, false, true, false])
    expect(container.querySelector('.mf-more')?.textContent).toBe('⋯ 1 lines')
    expect(spans().every((s, i) => s === before[i])).toBe(true)
    fold.click()
    flush()
    expect(container.querySelector('.mf-hidden')).toBeNull()
    expect(container.querySelector('.mf-more')).toBeNull()
  })

  it('exposes the manifest YAML/JSON toggle as a radiogroup with roving tabindex', () => {
    const { container } = render(() => <DetailDrawer ctx="test-ctx" node={configMap} onClose={() => {}} />)
    const group = container.querySelector('.manifest-format')!
    expect(group.getAttribute('role')).toBe('radiogroup')
    expect(group.getAttribute('aria-label')).toBe('Manifest format')
    const radios = [...group.querySelectorAll('[role="radio"]')] as HTMLButtonElement[]
    expect(radios.map((r) => r.textContent)).toEqual(['YAML', 'JSON'])
    expect(radios[0].getAttribute('aria-checked')).toBe('true')
    expect(radios[0].tabIndex).toBe(0)
    expect(radios[1].getAttribute('aria-checked')).toBe('false')
    expect(radios[1].tabIndex).toBe(-1)
    group.dispatchEvent(new KeyboardEvent('keydown', { key: 'ArrowRight', bubbles: true }))
    flush()
    expect(radios[1].getAttribute('aria-checked')).toBe('true')
    expect(radios[1].tabIndex).toBe(0)
    expect(radios[0].getAttribute('aria-checked')).toBe('false')
  })

  it('clicking an aggregated event source pill navigates via onNavigateRef', async () => {
    const deploy: KNode = { id: 'd1', kind: 'Deployment', name: 'web', namespace: 'shop', health: 'Degraded' }
    const refNavigated: string[] = []
    const { container, findByTitle } = render(() => (
      <DetailDrawer ctx="test-ctx"
        node={deploy}
        onNavigateRef={(ref) => {
          refNavigated.push(ref)
          return true
        }}
        onClose={() => {}}
      />
    ))
    emitEvents([{ type: 'Warning', reason: 'BackOff', message: 'crash-looping', count: 3, last: new Date().toISOString(), source: 'Pod/web-7d9f-2xkp' }])
    const tabs = [...container.querySelectorAll('.drawer-tabs button')] as HTMLButtonElement[]
    tabs.find((b) => b.textContent?.includes('Events'))!.click()
    const pill = (await findByTitle('Go to Pod/web-7d9f-2xkp')) as HTMLButtonElement
    pill.click()
    flush()
    expect(refNavigated).toEqual(['Pod/web-7d9f-2xkp'])
  })
})
