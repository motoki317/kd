import { cleanup, fireEvent, render } from '../testing'
import { createSignal, flush } from 'solid-js'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import LogViewer from './LogViewer'
import { LOG_BUFFER_CAPACITY } from '../logResume'

let eventSources: NoopEventSource[] = []
class NoopEventSource {
  url: string
  closed = false
  onerror: (() => void) | null = null
  listeners: Record<string, ((e: MessageEvent) => void)[]> = {}
  constructor(url: string | URL) {
    this.url = String(url)
    eventSources.push(this)
  }
  addEventListener(name: string, fn: (e: MessageEvent) => void) {
    ;(this.listeners[name] ||= []).push(fn)
  }
  deliver(name: string, payload?: unknown) {
    const ev = new MessageEvent(name, { data: JSON.stringify(payload) })
    for (const fn of this.listeners[name] ?? []) fn(ev)
    flush()
  }
  emit(name: string, payload?: unknown) {
    this.deliver(name, payload)
    commit()
  }
  close() { this.closed = true }
}
// The viewer commits lines on a timer. emit() runs that timer, and deliver() does not.
const commit = () => {
  vi.advanceTimersByTime(100)
  flush()
}
beforeEach(() => {
  eventSources = []
  vi.stubGlobal('EventSource', NoopEventSource)
  vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] })
})
afterEach(() => {
  cleanup()
  vi.useRealTimers()
  vi.unstubAllGlobals()
  // Saved settings, such as hidden levels, would change the next test.
  localStorage.clear()
})

const base = { namespace: 'shop', kind: 'Pod', name: 'web-1' }

describe('LogViewer', () => {
  it('offers a container picker only for a single multi-container pod, defaulting to All containers', () => {
    const { container } = render(() => <LogViewer ctx="test-ctx" {...base} aggregated={false} containers={['app', 'sidecar']} restarts={0} />)
    const select = container.querySelector('.logs-container') as HTMLSelectElement
    expect(select).toBeTruthy()
    const opts = [...select.querySelectorAll('option')].map((o) => o.textContent)
    expect(opts).toEqual(['All containers', 'app', 'sidecar'])
    expect(select.value).toBe('__all__')
  })

  it.each([
    { group: 'init', initContainers: ['init-migrate'], ephemeralContainers: [] },
    { group: 'ephemeral', initContainers: [], ephemeralContainers: ['debugger'] },
  ])('defaults one app plus an $group container to All containers', ({ initContainers, ephemeralContainers }) => {
    const { container } = render(() => (
      <LogViewer ctx="test-ctx" {...base} aggregated={false} containers={['app']}
        initContainers={initContainers} ephemeralContainers={ephemeralContainers} restarts={0} />
    ))
    const select = container.querySelector('.logs-container') as HTMLSelectElement
    expect(select.querySelector('option')?.value).toBe('__all__')
    expect(select.value).toBe('__all__')
    const params = new URL(eventSources.at(-1)!.url, window.location.origin).searchParams
    expect(params.get('container')).toBe('__all__')
    expect(params.get('timestamps')).toBe('true')
    expect(params.get('follow')).toBe('true')
    expect(container.querySelector('.logs-ts')?.getAttribute('aria-pressed')).toBe('true')
  })

  it('defaults a multi-container pod with a `main` to main, not the merged executor noise', () => {
    // An Argo Workflows step, where `wait` is the executor sidecar.
    const { container } = render(() => <LogViewer ctx="test-ctx" {...base} aggregated={false} containers={['init', 'wait', 'main']} restarts={0} />)
    const select = container.querySelector('.logs-container') as HTMLSelectElement
    expect(select.value).toBe('main')
    expect([...select.querySelectorAll('option')].map((o) => o.textContent)).toContain('All containers')
  })

  it.each([{ apps: ['main'] }, { apps: ['wait', 'main'] }])('keeps main as the default across all groups for $apps', ({ apps }) => {
    const { container } = render(() => (
      <LogViewer ctx="test-ctx" {...base} aggregated={false} containers={apps}
        initContainers={['init-migrate']} ephemeralContainers={['debugger']} restarts={0} />
    ))
    const select = container.querySelector('.logs-container') as HTMLSelectElement
    expect(select.value).toBe('main')
    expect([...select.querySelectorAll('option')].map(o => o.value)).toContain('__all__')
    expect(new URL(eventSources.at(-1)!.url, window.location.origin).searchParams.get('container')).toBe('main')
  })

  it('turns "waiting for log output…" into a terminal notice when the tailed resource is deleted', () => {
    const { container } = render(() => <LogViewer ctx="test-ctx" {...base} aggregated={false} containers={['app']} restarts={0} />)
    expect(container.querySelector('.logs-waiting')?.textContent).toContain('waiting for log output')
    eventSources.at(-1)!.emit('gone', {})
    expect(container.querySelector('.logs-waiting')?.textContent).toContain('log stream ended — the resource was deleted')
    eventSources.at(-1)!.emit('log', { pod: 'web-1', line: 'back from the dead' })
    expect(container.querySelector('.logs-waiting')).toBeNull()
    expect(container.textContent).toContain('back from the dead')
    eventSources.at(-1)!.emit('gone', {})
    expect(container.querySelector('.logs-waiting')?.textContent).toContain('log stream ended')
    expect(container.textContent).toContain('back from the dead')
  })

  it('hides the picker for a single-container pod and for aggregated logs', () => {
    const single = render(() => <LogViewer ctx="test-ctx" {...base} aggregated={false} containers={['app']} restarts={0} />)
    expect(single.container.querySelector('.logs-container')).toBeNull()
    const agg = render(() => <LogViewer ctx="test-ctx" namespace="shop" kind="Deployment" name="web" aggregated={true} containers={['app', 'sidecar']} restarts={0} />)
    expect(agg.container.querySelector('.logs-container')).toBeNull()
  })

  it('lists init containers in their own optgroup so a failed init container’s logs are reachable', () => {
    const { container } = render(() => (
      <LogViewer ctx="test-ctx" {...base} aggregated={false} containers={['app']} initContainers={['init-fs', 'init-migrate']} restarts={0} />
    ))
    const select = container.querySelector('.logs-container')
    expect(select).toBeTruthy()
    const groups = [...select!.querySelectorAll('optgroup')].map((g) => g.label)
    expect(groups).toEqual(['Init containers', 'App containers'])
    const initOpts = [...select!.querySelectorAll('optgroup[label="Init containers"] option')].map((o) => o.textContent)
    expect(initOpts).toEqual(['init-fs', 'init-migrate'])
  })

  it('keeps the picker a flat list for app-only pods', () => {
    const { container } = render(() => (
      <LogViewer ctx="test-ctx" {...base} aggregated={false} containers={['app', 'sidecar']} initContainers={[]} restarts={0} />
    ))
    const select = container.querySelector('.logs-container')!
    expect(select.querySelectorAll('optgroup').length).toBe(0)
    expect(select.querySelectorAll('option').length).toBe(3)
  })

  it('groups init, app, and ephemeral choices in order and streams the selected debug container', () => {
    const { container } = render(() => (
      <LogViewer
        ctx="test-ctx" {...base} aggregated={false} restarts={0}
        containers={['app', 'worker']} initContainers={['setup-b', 'setup-a']} ephemeralContainers={['debug-b', 'debug-a']}
      />
    ))
    const select = container.querySelector('.logs-container') as HTMLSelectElement
    const groups = [...select.querySelectorAll('optgroup')]
    expect(groups.map((g) => g.label)).toEqual(['Init containers', 'App containers', 'Ephemeral containers'])
    expect(groups.map((g) => [...g.querySelectorAll('option')].map((o) => o.value))).toEqual([
      ['setup-b', 'setup-a'], ['app', 'worker'], ['debug-b', 'debug-a'],
    ])
    fireEvent.change(select, { target: { value: 'debug-a' } })
    expect(eventSources.at(-1)!.url).toContain('container=debug-a')
  })

  it('keeps the selected worker stream when an ephemeral join replaces the flat picker options', () => {
    const [ephemeral, setEphemeral] = createSignal<string[]>([])
    const { container } = render(() => (
      <LogViewer ctx="test-ctx" {...base} aggregated={false} containers={['app', 'worker']} ephemeralContainers={ephemeral()} restarts={0} />
    ))
    const select = container.querySelector('.logs-container') as HTMLSelectElement
    expect(select.querySelectorAll('optgroup')).toHaveLength(0)
    fireEvent.change(select, { target: { value: 'worker' } })
    expect(select.value).toBe('worker')
    const stream = eventSources.at(-1)!
    const connections = eventSources.length
    expect(new URL(stream.url, window.location.origin).searchParams.get('container')).toBe('worker')
    setEphemeral(['debugger'])
    flush()
    expect([...select.querySelectorAll('optgroup')].map((g) => g.label)).toEqual(['App containers', 'Ephemeral containers'])
    expect([...select.querySelectorAll('option')].map((o) => o.value)).toEqual(['__all__', 'app', 'worker', 'debugger'])
    expect(select.value).toBe('worker')
    expect(eventSources).toHaveLength(connections)
    expect(eventSources.at(-1)).toBe(stream)
    fireEvent.change(select, { target: { value: '__all__' } })
    expect(eventSources).toHaveLength(connections + 1)
    expect(new URL(eventSources.at(-1)!.url, window.location.origin).searchParams.get('container')).toBe('__all__')
  })

  it('shows a picker with an ephemeral optgroup when a debug container joins a one-container pod without reconnecting the app stream', () => {
    const [ephemeral, setEphemeral] = createSignal<string[]>([])
    const { container } = render(() => (
      <LogViewer ctx="test-ctx" {...base} aggregated={false} containers={['app']} ephemeralContainers={ephemeral()} restarts={0} />
    ))
    expect(container.querySelector('.logs-container')).toBeNull()
    setEphemeral(['debugger'])
    flush()
    const select = container.querySelector('.logs-container') as HTMLSelectElement
    expect([...select.querySelectorAll('optgroup')].map((g) => g.label)).toEqual(['App containers', 'Ephemeral containers'])
    expect([...select.querySelectorAll('option')].map((o) => o.value)).toEqual(['__all__', 'app', 'debugger'])
    expect(select.value).toBe('app')
    expect(eventSources).toHaveLength(1)
  })

  it('resets the container choice when the same pod name is selected in another namespace', () => {
    const [ns, setNs] = createSignal('shop')
    const { container } = render(() => (
      <LogViewer ctx="test-ctx" namespace={ns()} kind="Pod" name="redis-0" aggregated={false} containers={['app', 'metrics']} restarts={0} />
    ))
    const select = () => container.querySelector('.logs-container') as HTMLSelectElement
    fireEvent.change(select(), { target: { value: 'metrics' } })
    setNs('team-a')
    flush()
    const url = new URL(eventSources.at(-1)!.url, window.location.origin)
    expect(url.pathname).toContain('/namespaces/team-a/')
    expect(url.searchParams.get('container')).toBe('__all__')
    expect(select().value).toBe('__all__')
    expect(eventSources).toHaveLength(3) // mount, pick, switch: the reset must not reconnect twice
  })

  it('requests timestamps without showing the time column or restarting when toggled', () => {
    const { container } = render(() => <LogViewer ctx="test-ctx" {...base} aggregated={false} containers={['app']} restarts={0} />)
    const es = eventSources.at(-1)!
    expect(new URL(es.url, window.location.origin).searchParams.get('timestamps')).toBe('true')
    es.emit('open')
    es.emit('log', { pod: 'web-1', container: 'app', time: '2021-05-21T12:00:00.799799345Z', line: 'hello' })
    expect(container.querySelector('.log-time')).toBeNull()
    ;(container.querySelector('.logs-ts') as HTMLButtonElement).click()
    flush()
    expect(container.querySelector('.log-time')?.getAttribute('title')).toBe('2021-05-21T12:00:00.799799345Z')
    expect(eventSources).toHaveLength(1)
    ;(container.querySelector('.logs-ts') as HTMLButtonElement).click()
    flush()
    expect(container.querySelector('.log-time')).toBeNull()
    expect(container.querySelectorAll('.log-line')).toHaveLength(1)
  })

  it('commits waiting lines together, in order, trimmed to the buffer', () => {
    const { container } = render(() => <LogViewer ctx="test-ctx" {...base} aggregated={false} containers={['app']} restarts={0} />)
    const es = eventSources.at(-1)!
    for (let i = 0; i < LOG_BUFFER_CAPACITY + 2; i++) es.deliver('log', { pod: 'web-1', line: `line ${i}` })
    const shown = () => [...container.querySelectorAll('.log-line')].map((l) => l.textContent)
    expect(shown()).toHaveLength(0)
    commit()
    expect(shown()).toEqual(Array.from({ length: LOG_BUFFER_CAPACITY }, (_, i) => `line ${i + 2}`))
  })

  it('shows the waiting lines, not an empty notice, when a previous dump finishes', () => {
    const { container } = render(() => <LogViewer ctx="test-ctx" {...base} aggregated={false} containers={['app']} restarts={1} />)
    const es = eventSources.at(-1)!
    es.deliver('log', { pod: 'web-1', line: 'panic: boom' })
    es.deliver('done')
    expect(container.querySelector('.logs-waiting')).toBeNull()
    expect(container.querySelector('.log-line')?.textContent).toContain('panic: boom')
  })

  it('drops waiting lines when the resource changes', () => {
    const [name, setName] = createSignal('web-1')
    const { container } = render(() => <LogViewer ctx="test-ctx" namespace="shop" kind="Pod" name={name()} aggregated={false} containers={['app']} restarts={0} />)
    eventSources.at(-1)!.deliver('log', { pod: 'web-1', line: 'from web-1' })
    setName('web-2')
    flush()
    eventSources.at(-1)!.deliver('log', { pod: 'web-2', line: 'from web-2' })
    commit()
    expect([...container.querySelectorAll('.log-line')].map((l) => l.textContent)).toEqual(['from web-2'])
  })

  it('does not repeat a line that was waiting when the stream reconnected', () => {
    const { container } = render(() => <LogViewer ctx="test-ctx" {...base} aggregated={false} containers={['app']} restarts={0} />)
    const es = eventSources.at(-1)!
    const log = { pod: 'web-1', container: 'app', time: '2021-05-21T12:00:00.799799345Z', line: 'once' }
    es.deliver('open')
    es.deliver('log', log)
    es.deliver('open')
    es.deliver('log', log)
    commit()
    expect(container.querySelectorAll('.log-line')).toHaveLength(1)
  })

  it.each([
    { mode: 'single-container follow', containers: ['app'], aggregated: false, previous: false },
    { mode: 'merged follow', containers: ['app', 'sidecar'], aggregated: false, previous: false },
    { mode: 'workload follow', containers: [], aggregated: true, previous: false },
    { mode: 'previous logs', containers: ['app'], aggregated: false, previous: true },
  ])('drops replay and keeps gap lines in $mode', ({ containers, aggregated, previous }) => {
    const { container } = render(() => <LogViewer ctx="test-ctx" {...base} aggregated={aggregated} containers={containers} restarts={1} status="Running" />)
    if (previous) fireEvent.click(container.querySelector('.logs-prev')!)
    const es = eventSources.at(-1)!
    const params = new URL(es.url, window.location.origin).searchParams
    expect(params.get('timestamps')).toBe('true')
    expect(params.get('follow')).toBe(previous ? 'false' : 'true')
    es.emit('open')
    const older = '2021-05-21T12:00:00.799799344Z'
    const last = '2021-05-21T12:00:00.799799345Z'
    const newer = '2021-05-21T12:00:00.799799346Z'
    const tail = [
      { pod: 'web-1', container: 'app', time: older, line: 'earlier' },
      { pod: 'web-1', container: 'app', time: last, line: 'burst' },
      { pod: 'web-1', container: 'app', time: last, line: 'burst' },
    ]
    tail.forEach(log => es.emit('log', log))
    es.onerror?.()
    flush()
    expect(container.querySelector('.logs-error')?.textContent).toBe('stream interrupted')
    es.emit('open')
    expect(container.querySelector('.logs-error')).toBeNull()
    expect(container.querySelectorAll('.log-line')).toHaveLength(3)
    ;[...tail, tail[2], { ...tail[2], line: 'gap at boundary' }, { ...tail[2], time: newer }].forEach(log => es.emit('log', log))
    expect([...container.querySelectorAll('.log-line')].map(el => {
      const copy = el.cloneNode(true) as HTMLElement
      copy.querySelectorAll('.log-pod, .log-time').forEach(label => label.remove())
      return copy.textContent
    }))
      .toEqual(['earlier', 'burst', 'burst', 'burst', 'gap at boundary', 'burst'])
    if (containers.length === 1) expect(container.querySelector('.log-time')).toBeNull()
    es.onerror?.()
    flush()
    es.emit('open')
    es.emit('log', { ...tail[2], line: 'gap at boundary' })
    es.emit('log', { ...tail[2], time: newer })
    expect(container.querySelectorAll('.log-line')).toHaveLength(6)
    expect(container.querySelector('.logs-error')).toBeNull()
  })

  it.each(['ctx', 'namespace', 'kind', 'name', 'container', 'previous'])('starts fresh resume state when %s changes', (field) => {
    const [target, setTarget] = createSignal({ ctx: 'test-ctx', ...base })
    const { container } = render(() => <LogViewer {...target()} aggregated={false} containers={['wait', 'main']} restarts={1} status="Running" />)
    const es = eventSources.at(-1)!
    const log = { pod: 'web-1', container: 'main', time: '2021-05-21T12:00:00.799799345Z', line: 'burst' }
    es.emit('open')
    es.emit('log', log)
    es.emit('open')
    es.emit('log', log)
    expect(container.querySelectorAll('.log-line')).toHaveLength(1)
    if (field === 'container') fireEvent.change(container.querySelector('.logs-container')!, { target: { value: 'wait' } })
    else if (field === 'previous') fireEvent.click(container.querySelector('.logs-prev')!)
    else setTarget(value => ({ ...value, [field]: `${value[field as keyof typeof value]}-other` }))
    flush()
    expect(es.closed).toBe(true)
    expect(container.querySelectorAll('.log-line')).toHaveLength(0)
    const fresh = eventSources.at(-1)!
    expect(fresh).not.toBe(es)
    fresh.emit('open')
    fresh.emit('log', log)
    expect(container.querySelectorAll('.log-line')).toHaveLength(1)
  })

  // Not every browser puts a scrollable region in the tab order.
  it('makes the log scroll region keyboard-focusable', () => {
    const { container } = render(() => <LogViewer ctx="test-ctx" {...base} aggregated={false} containers={['app']} restarts={0} />)
    expect(container.querySelector('pre.logs-body')?.getAttribute('tabindex')).toBe('0')
  })

  it('toggles line wrapping and persists the preference', () => {
    localStorage.removeItem('kd:logsWrap')
    const { container } = render(() => <LogViewer ctx="test-ctx" {...base} aggregated={false} containers={['app']} restarts={0} />)
    const body = container.querySelector('pre.logs-body')!
    const toggle = container.querySelector('.logs-wrap') as HTMLButtonElement
    expect(toggle).toBeTruthy()
    expect(body.classList.contains('no-wrap')).toBe(false)
    expect(toggle.getAttribute('aria-pressed')).toBe('true')
    expect(toggle.classList.contains('active')).toBe(true)
    toggle.click()
    flush()
    expect(body.classList.contains('no-wrap')).toBe(true)
    expect(toggle.getAttribute('aria-pressed')).toBe('false')
    expect(localStorage.getItem('kd:logsWrap')).toBe('0')
    localStorage.removeItem('kd:logsWrap')
  })

  it('hides the line filter until there are log lines', () => {
    const { container } = render(() => <LogViewer ctx="test-ctx" {...base} aggregated={false} containers={['app']} restarts={0} />)
    expect(container.querySelector('.logs-filter')).toBeNull()
  })

  it('offers the previous-logs toggle only when a single pod has restarts', () => {
    const withRestarts = render(() => <LogViewer ctx="test-ctx" {...base} aggregated={false} containers={['app']} restarts={3} />)
    expect(withRestarts.container.querySelector('.logs-prev')).toBeTruthy()
    cleanup()
    const noRestarts = render(() => <LogViewer ctx="test-ctx" {...base} aggregated={false} containers={['app']} restarts={0} />)
    expect(noRestarts.container.querySelector('.logs-prev')).toBeNull()
  })

  it('shows "no logs yet" when the stream errors on a non-Running pod', async () => {
    const { findByText } = render(() => (
      <LogViewer ctx="test-ctx" {...base} aggregated={false} containers={['app']} restarts={0} status="Pending" />
    ))
    eventSources[0].onerror?.()
    flush()
    await findByText('no logs yet')
  })

  it('shows "no previous logs" when a finished previous-logs dump produced nothing', async () => {
    const { container, findByText } = render(() => (
      <LogViewer ctx="test-ctx" {...base} aggregated={false} containers={['app']} restarts={3} status="Running" />
    ))
    expect(container.querySelector('.logs-waiting')?.textContent).toBe('waiting for log output…')
    eventSources[0].emit('done', {})
    await findByText('no previous logs for this container')
  })

  it('shows "stream interrupted" when the stream errors on a Running pod', async () => {
    const { findByText } = render(() => (
      <LogViewer ctx="test-ctx" {...base} aggregated={false} containers={['app']} restarts={0} status="Running" />
    ))
    eventSources[0].onerror?.()
    flush()
    await findByText('stream interrupted')
  })

  it('tells a finished run apart from a silent live one in the empty state', () => {
    const { container } = render(() => (
      <LogViewer ctx="test-ctx" {...base} aggregated containers={[]} restarts={0} status="Succeeded" />
    ))
    expect(container.querySelector('.logs-waiting')?.textContent).toContain('this run already finished')
    cleanup()
    const live = render(() => (
      <LogViewer ctx="test-ctx" {...base} aggregated containers={[]} restarts={0} status="Running" />
    ))
    expect(live.container.querySelector('.logs-waiting')?.textContent).toBe('waiting for log output…')
  })

  it('tells a never-run scheduled resource apart from a silent live one', () => {
    const { container } = render(() => (
      <LogViewer ctx="test-ctx" {...base} aggregated containers={[]} restarts={0} status="30 3 * * *" neverRan />
    ))
    expect(container.querySelector('.logs-waiting')?.textContent).toContain('has not run yet')
  })

  it('names the hidden-line count and offers a reset when a filter hides every line', async () => {
    const { container, findByText } = render(() => (
      <LogViewer ctx="test-ctx" {...base} aggregated={false} containers={['app']} restarts={0} status="Running" />
    ))
    expect(container.querySelector('.logs-waiting')?.textContent).toBe('waiting for log output…')
    // Both are INFO lines in klog format.
    const es = eventSources[0]
    es.emit('log', { line: 'I0521 12:00:00.000000 1 main.go:1] starting' })
    es.emit('log', { line: 'I0521 12:00:01.000000 1 main.go:2] ready' })
    await findByText('starting', { exact: false })
    const levelBtns = [...container.querySelectorAll('.logs-levels button')] as HTMLButtonElement[]
    levelBtns.forEach((b) => {
      if (b.getAttribute('aria-pressed') === 'true') fireEvent.click(b)
    })
    expect(container.querySelector('.logs-waiting')?.textContent).toContain('all 2 lines hidden by the active filters')
    const reset = container.querySelector('.logs-clear-filters') as HTMLButtonElement
    expect(reset).toBeTruthy()
    reset.click()
    flush()
    expect(container.querySelectorAll('.log-line').length).toBe(2)
    expect(container.querySelector('.logs-waiting')).toBeNull()
  })

  it('defaults a multi-container pod to a merged view, labelling and timestamp-ordering by container', async () => {
    const { container, findByText } = render(() => (
      <LogViewer ctx="test-ctx" {...base} aggregated={false} containers={['app', 'sidecar']} restarts={0} status="Running" />
    ))
    const es = eventSources[0]
    // Old lines arrive grouped by container, not in order of time.
    es.emit('log', { container: 'sidecar', time: '2021-05-21T12:00:02Z', line: 'proxy up' })
    es.emit('log', { container: 'app', time: '2021-05-21T12:00:01Z', line: 'app boot' })
    es.emit('log', { container: 'app', time: '2021-05-21T12:00:03Z', line: 'app ready' })
    await findByText('app boot', { exact: false })
    const lines = [...container.querySelectorAll('.log-line')]
    expect(lines.map((l) => l.textContent?.match(/app boot|proxy up|app ready/)?.[0])).toEqual([
      'app boot',
      'proxy up',
      'app ready',
    ])
    const labels = lines.map((l) => l.querySelector('.log-pod')?.textContent)
    expect(labels).toEqual(['app', 'sidecar', 'app'])
    const chips = [...container.querySelectorAll('.logs-pod-chip')].map((c) => c.textContent)
    expect(chips.sort()).toEqual(['app', 'sidecar'])
    expect(container.querySelector('.logs-ts')?.getAttribute('aria-pressed')).toBe('true')
    expect(lines.every((l) => l.querySelector('.log-time'))).toBe(true)
  })

  it('interleaves initial dumps, a late init tail, followed lines, and a newly attached ephemeral source by nanosecond time', () => {
    const [ephemeral, setEphemeral] = createSignal<string[]>([])
    const { container } = render(() => (
      <LogViewer ctx="test-ctx" {...base} aggregated={false} containers={['app', 'worker']}
        initContainers={['init-migrate', 'proxy']} ephemeralContainers={ephemeral()} restarts={0} status="Running" />
    ))
    const es = eventSources.at(-1)!
    const history = [
      { container: 'app', time: '2021-05-21T12:00:00.000000002Z', line: 'app boot' },
      { container: 'proxy', time: '2021-05-21T12:00:00.000000004Z', line: 'proxy up' },
      { container: 'app', time: '2021-05-21T12:00:00.000000006Z', line: 'app ready' },
    ]
    const assertOrder = (expected: typeof history) => {
      const rows = [...container.querySelectorAll('.log-line')]
      expect(rows.map(row => ({
        container: row.querySelector('.log-pod')?.textContent,
        time: row.querySelector('.log-time')?.getAttribute('title'),
      }))).toEqual(expected.map(({ container, time }) => ({ container, time })))
      expected.forEach((entry, i) => expect(rows[i].textContent).toContain(entry.line))
    }
    for (const entry of [history[1], history[0], history[2]]) es.emit('log', entry)
    assertOrder(history)

    const init = { container: 'init-migrate', time: '2021-05-21T12:00:00.000000001Z', line: 'migration complete' }
    es.emit('log', init)
    assertOrder([init, ...history])

    const followed = { container: 'app', time: '2021-05-21T12:00:00.000000008Z', line: 'request handled' }
    es.emit('log', followed)
    assertOrder([init, ...history, followed])

    const streams = eventSources.length
    setEphemeral(['debugger'])
    flush()
    expect(eventSources).toHaveLength(streams)
    expect([...container.querySelectorAll<HTMLOptionElement>('optgroup[label="Ephemeral containers"] option')].map(o => o.value)).toEqual(['debugger'])
    const debug = { container: 'debugger', time: '2021-05-21T12:00:00.000000005Z', line: 'debug inspection' }
    es.emit('log', debug)
    assertOrder([init, history[0], history[1], debug, history[2], followed])

    es.emit('log', history[2])
    assertOrder([init, history[0], history[1], debug, history[2], history[2], followed])
    expect([...container.querySelectorAll('.logs-pod-chip')].map(chip => chip.textContent)).toEqual(['app', 'debugger', 'init-migrate', 'proxy'])
  })

  it('orders aggregated pod logs by emission time without showing timestamps by default', async () => {
    const { container, findByText } = render(() => (
      <LogViewer ctx="test-ctx" namespace="shop" kind="Deployment" name="web" aggregated={true} containers={['app']} restarts={0} status="Running" />
    ))
    const es = eventSources[0]
    es.emit('log', { pod: 'pod-b', time: '2021-05-21T12:00:02Z', line: 'pod b ready' })
    es.emit('log', { pod: 'pod-a', time: '2021-05-21T12:00:01Z', line: 'pod a boot' })
    es.emit('log', { pod: 'pod-a', time: '2021-05-21T12:00:03Z', line: 'pod a ready' })
    await findByText('pod a boot', { exact: false })
    const lines = [...container.querySelectorAll('.log-line')]
    expect(lines.map((l) => l.textContent?.match(/pod a boot|pod b ready|pod a ready/)?.[0])).toEqual([
      'pod a boot',
      'pod b ready',
      'pod a ready',
    ])
    expect(lines.map((l) => l.querySelector('.log-pod')?.textContent)).toEqual(['pod-a', 'pod-b', 'pod-a'])
    expect(new URL(es.url, window.location.origin).searchParams.get('timestamps')).toBe('true')
    expect(container.querySelector('.logs-ts')?.getAttribute('aria-pressed')).toBe('false')
    expect(container.querySelector('.log-time')).toBeNull()
  })

  it('lets the operator turn the combined-mode timestamps back off', async () => {
    const { container, findByText } = render(() => (
      <LogViewer ctx="test-ctx" {...base} aggregated={false} containers={['app', 'sidecar']} restarts={0} status="Running" />
    ))
    const es = eventSources[0]
    es.emit('log', { container: 'app', time: '2021-05-21T12:00:01Z', line: 'app boot' })
    await findByText('app boot', { exact: false })
    const toggle = container.querySelector('.logs-ts') as HTMLButtonElement
    expect(toggle.getAttribute('aria-pressed')).toBe('true')
    toggle.click()
    flush()
    expect(toggle.getAttribute('aria-pressed')).toBe('false')
    expect(container.querySelector('.log-time')).toBeNull()
  })

  it('shows the shown/total count for a level filter, not only a text filter', async () => {
    const { container, findByText } = render(() => (
      <LogViewer ctx="test-ctx" {...base} aggregated={false} containers={['app']} restarts={0} status="Running" />
    ))
    const es = eventSources[0]
    es.emit('log', { line: 'E0521 12:00:00.000000 1 main.go:1] boom' }) // klog error
    es.emit('log', { line: 'I0521 12:00:01.000000 1 main.go:2] ready' }) // klog info
    await findByText('boom', { exact: false })
    expect(container.querySelector('.logs-count')).toBeNull()
    const infoChip = [...container.querySelectorAll('.logs-levels button')].find((b) => b.textContent === 'INF') as HTMLButtonElement
    infoChip.click()
    flush()
    expect(container.querySelector('.logs-count')?.textContent).toBe('1/2')
  })

  it('renders a JSON log line message-first with the extras dimmed; plain lines stay raw', async () => {
    const { container, findByText } = render(() => (
      <LogViewer ctx="test-ctx" {...base} aggregated={false} containers={['app']} restarts={0} status="Running" />
    ))
    const es = eventSources[0]
    es.emit('log', { line: '{"@timestamp":"2026-06-05T13:57:56.364Z","log.level":"INFO","message":"node started","node":"es-0"}' })
    es.emit('log', { line: 'plain stdout line, not json' })
    await findByText('node started', { exact: false })
    const msg = container.querySelector('.log-msg')
    expect(msg?.textContent).toBe('node started')
    expect(container.querySelector('.log-json-extra')?.textContent?.trim()).toBe('node=es-0')
    expect(msg?.closest('.log-line')?.querySelector('.log-level-info')).toBeTruthy()
    const plain = [...container.querySelectorAll('.log-line')].find((l) => /plain stdout/.test(l.textContent || ''))
    expect(plain?.querySelector('.log-msg')).toBeNull()
  })

  it('gives the "Aa" case toggle a worded accessible name (not just the glyph)', async () => {
    const { container, findByText } = render(() => (
      <LogViewer ctx="test-ctx" {...base} aggregated={false} containers={['app']} restarts={0} status="Running" />
    ))
    const es = eventSources[0]
    es.emit('log', { line: 'hello' }) // the button appears only when there are lines
    await findByText('hello', { exact: false })
    const caseBtn = container.querySelector('.logs-case') as HTMLButtonElement
    expect(caseBtn).toBeTruthy()
    expect(caseBtn.textContent).toBe('Aa')
    expect(caseBtn.getAttribute('aria-label')).toBe('Match case')
    expect(caseBtn.getAttribute('aria-pressed')).toBe('false')
  })

  it('lets the user scroll up while lines keep arriving, even in small steps', () => {
    // No frame runs: at a high rate, the next lines arrive before one does.
    vi.stubGlobal('requestAnimationFrame', () => 0)
    const { container } = render(() => <LogViewer ctx="test-ctx" {...base} aggregated={false} containers={['app']} restarts={0} />)
    const pre = container.querySelector('pre.logs-body') as HTMLElement
    let height = 1000
    let top = 0
    Object.defineProperty(pre, 'clientHeight', { value: 200 })
    Object.defineProperty(pre, 'scrollHeight', { get: () => height })
    Object.defineProperty(pre, 'scrollTop', { get: () => top, set: (v: number) => (top = Math.min(v, height - 200)) })
    const es = eventSources.at(-1)!
    es.emit('log', { line: 'first' })
    pre.dispatchEvent(new Event('scroll')) // the viewer's own scroll
    expect(top).toBe(800)
    expect(container.querySelector('.logs-jump')).toBeNull()
    top -= 10 // the user scrolls, and the next lines arrive before the browser reports it
    height += 20
    es.emit('log', { line: 'second' })
    pre.dispatchEvent(new Event('scroll'))
    flush()
    expect(top).toBe(790)
    expect(container.querySelector('.logs-jump')?.textContent).toContain('Latest')
    top = height - 200 // back at the tail
    pre.dispatchEvent(new Event('scroll'))
    flush()
    height += 20
    es.emit('log', { line: 'third' })
    expect(top).toBe(height - 200)
    expect(container.querySelector('.logs-jump')).toBeNull()
  })

  it('Latest button advertises unseen line count while scrolled up', () => {
    const { container } = render(() => (
      <LogViewer ctx="test-ctx" {...base} aggregated={false} containers={['app']} restarts={0} status="Running" />
    ))
    const es = eventSources[0]
    es.emit('log', { line: 'first' })
    expect(container.querySelector('.logs-jump')).toBeNull()
    // The viewer also assigns scrollTop, so the property must be writable.
    const pre = container.querySelector('pre.logs-body') as HTMLElement
    Object.defineProperty(pre, 'scrollHeight', { value: 1000, configurable: true })
    Object.defineProperty(pre, 'scrollTop', { value: 800, configurable: true, writable: true })
    Object.defineProperty(pre, 'clientHeight', { value: 200, configurable: true })
    pre.dispatchEvent(new Event('scroll'))
    flush()
    pre.scrollTop = 100
    pre.dispatchEvent(new Event('scroll'))
    flush()
    es.emit('log', { line: 'a' })
    es.emit('log', { line: 'b' })
    es.emit('log', { line: 'c' })
    expect(container.querySelector('.logs-jump-count')?.textContent).toBe('3')
  })

  it('offers per-pod toggles for an aggregated stream and hides a pod when clicked', async () => {
    const { container, findByText } = render(() => (
      <LogViewer ctx="test-ctx" namespace="shop" kind="Deployment" name="web" aggregated={true} containers={['app']} restarts={0} status="Running" />
    ))
    const es = eventSources[0]
    es.emit('log', { pod: 'web-aaa', line: 'from aaa' })
    es.emit('log', { pod: 'web-bbb', line: 'from bbb' })
    await findByText('from aaa')
    await findByText('from bbb')
    const chips = [...container.querySelectorAll('.logs-pod-chip')] as HTMLButtonElement[]
    expect(chips.length).toBe(2)
    const aaa = chips.find((c) => c.textContent?.includes('web-aaa'))!
    aaa.click()
    flush()
    const body = container.querySelector('pre.logs-body')!
    expect(body.textContent).not.toContain('from aaa')
    expect(body.textContent).toContain('from bbb')
    expect(aaa.getAttribute('aria-pressed')).toBe('false')
  })

  it('shows no per-pod chips for a single-pod (non-aggregated) stream', async () => {
    const { container, findByText } = render(() => (
      <LogViewer ctx="test-ctx" {...base} aggregated={false} containers={['app']} restarts={0} status="Running" />
    ))
    eventSources[0].emit('log', { pod: 'web-1', line: 'solo line' })
    await findByText('solo line')
    expect(container.querySelectorAll('.logs-pod-chip').length).toBe(0)
  })

  it('offers a jump-to-error control only when error lines exist, and flashes the target', async () => {
    Element.prototype.scrollIntoView = vi.fn() // jsdom has no scrollIntoView
    const { container, findByText } = render(() => (
      <LogViewer ctx="test-ctx" {...base} aggregated={false} containers={['app']} restarts={0} status="Running" />
    ))
    const es = eventSources[0]
    es.emit('log', { line: 'I0521 1 main.go:1] starting up' })
    await findByText(/starting up/)
    expect(container.querySelector('.logs-errjump')).toBeNull()
    es.emit('log', { line: 'E0521 1 main.go:2] first boom' })
    es.emit('log', { line: 'E0521 1 main.go:3] second crash' })
    await findByText(/second crash/)
    const btn = container.querySelector('.logs-errjump') as HTMLButtonElement
    expect(btn).toBeTruthy()
    expect(btn.textContent).toContain('2')
    const lineWith = (t: string) => [...container.querySelectorAll('.log-line')].find((l) => l.textContent?.includes(t))!
    btn.click()
    flush()
    // jsdom never fires animationend, so the class stays on earlier targets.
    expect(lineWith('first boom').classList.contains('log-line-flash')).toBe(true)
    expect(lineWith('starting up').classList.contains('log-line-flash')).toBe(false)
    btn.click()
    expect(lineWith('second crash').classList.contains('log-line-flash')).toBe(true)
  })

  it('tags each line with its detected level class — the hook the severity left-accent styles', async () => {
    // The CSS uses these classes to color the left edge of the line.
    const { container, findByText } = render(() => (
      <LogViewer ctx="test-ctx" {...base} aggregated={false} containers={['app']} restarts={0} status="Running" />
    ))
    const es = eventSources[0]
    es.emit('log', { line: 'I0521 1 main.go:1] all good' })
    es.emit('log', { line: 'E0521 1 main.go:2] boom' })
    await findByText(/boom/)
    const lineWith = (t: string) => [...container.querySelectorAll('.log-line')].find((l) => l.textContent?.includes(t))!
    expect(lineWith('boom').querySelector('.log-level-error')).toBeTruthy()
    expect(lineWith('all good').querySelector('.log-level-info')).toBeTruthy()
    expect(lineWith('all good').querySelector('.log-level-error')).toBeNull()
  })

  it('highlights filter matches with <mark> inside the kept lines', async () => {
    const { container, findByPlaceholderText } = render(() => (
      <LogViewer ctx="test-ctx" {...base} aggregated={false} containers={['app']} restarts={0} status="Running" />
    ))
    eventSources[0].emit('log', { line: 'ERROR connect to db ConneCT again' })
    const filter = (await findByPlaceholderText(/filter…/)) as HTMLInputElement
    filter.value = 'connect'
    filter.dispatchEvent(new Event('input', { bubbles: true }))
    flush()
    expect(container.querySelectorAll('.log-match').length).toBe(2)
    const texts = [...container.querySelectorAll('.log-match')].map((e) => e.textContent)
    expect(texts).toEqual(['connect', 'ConneCT'])
  })
})
