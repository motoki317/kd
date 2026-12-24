import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { streamGraph, streamLogs, streamNamespaces, type NamespaceInfo } from './api'

// jsdom has no EventSource. Each reconnect adds an instance.
class MockEventSource {
  static instances: MockEventSource[] = []
  url: string
  closed = false
  onerror: ((e: unknown) => void) | null = null
  private listeners: Record<string, ((e: unknown) => void)[]> = {}
  constructor(url: string) {
    this.url = url
    MockEventSource.instances.push(this)
  }
  addEventListener(name: string, fn: (e: unknown) => void) {
    ;(this.listeners[name] ??= []).push(fn)
  }
  close() {
    // Unlike a real source, this one still delivers after close(), so that tests can send a late
    // event from a replaced source.
    this.closed = true
  }
  emit(name: string, data = '') {
    for (const fn of this.listeners[name] ?? []) fn({ data })
  }
  error() {
    this.onerror?.({})
  }
  static reset() {
    MockEventSource.instances = []
  }
  static get count() {
    return MockEventSource.instances.length
  }
  static get last() {
    return MockEventSource.instances[MockEventSource.instances.length - 1]
  }
}

const nsPayload = (list: NamespaceInfo[]) => JSON.stringify({ namespaces: list })

beforeEach(() => {
  vi.useFakeTimers()
  MockEventSource.reset()
  vi.stubGlobal('EventSource', MockEventSource)
})
afterEach(() => {
  vi.unstubAllGlobals()
  vi.restoreAllMocks()
  vi.useRealTimers()
})

describe('streamLogs watchdog', () => {
  it.each([false, true])('reconnects after the stale window with previous=%s and preserves the URL', previous => {
    const close = streamLogs('ctx', 'shop', 'Pod', 'shop-0', { container: '__all__', tailLines: 200, previous }, { log: () => {} })
    const first = MockEventSource.last
    expect(new URL(first.url, window.location.origin).searchParams.get('timestamps')).toBe('true')
    first.emit('open')
    vi.advanceTimersByTime(39_999)
    expect(MockEventSource.count).toBe(1)
    vi.advanceTimersByTime(1)
    expect(MockEventSource.count).toBe(2)
    expect(first.closed).toBe(true)
    expect(MockEventSource.last.url).toBe(first.url)
    close()
  })

  it('reports every native and watchdog open while ignoring superseded opens', () => {
    const opened = vi.fn()
    const close = streamLogs('ctx', 'shop', 'Pod', 'shop-0', {}, { log: () => {}, open: opened })
    const first = MockEventSource.last
    first.emit('open')
    expect(opened).toHaveBeenCalledTimes(1)
    vi.advanceTimersByTime(40_000)
    first.emit('open')
    expect(opened).toHaveBeenCalledTimes(1)
    const replacement = MockEventSource.last
    replacement.emit('open')
    expect(opened).toHaveBeenCalledTimes(2)
    replacement.error()
    replacement.emit('open')
    expect(opened).toHaveBeenCalledTimes(3)
    vi.advanceTimersByTime(40_000)
    replacement.emit('open')
    expect(opened).toHaveBeenCalledTimes(3)
    MockEventSource.last.emit('open')
    expect(opened).toHaveBeenCalledTimes(4)
    close()
  })

  it('stays on one connection while log events keep arriving', () => {
    const close = streamLogs('ctx', 'shop', 'Pod', 'shop-0', {}, { log: () => {} })
    const es = MockEventSource.last
    es.emit('open')
    for (let i = 0; i < 8; i++) {
      vi.advanceTimersByTime(15_000)
      es.emit('log', JSON.stringify({ pod: 'shop-0', line: 'burst' }))
    }
    expect(MockEventSource.count).toBe(1)
    close()
  })

  it('re-attaches every log handler and ignores events from a superseded source', () => {
    const received = vi.fn()
    const errored = vi.fn()
    const done = vi.fn()
    const gone = vi.fn()
    const close = streamLogs('ctx', 'shop', 'Pod', 'shop-0', {}, { log: received, error: errored, done, gone })
    const first = MockEventSource.last
    first.emit('open')
    vi.advanceTimersByTime(40_000)
    const log = { pod: 'shop-0', container: 'app', line: 'burst' }
    first.emit('log', JSON.stringify(log))
    first.emit('done')
    first.emit('gone')
    first.error()
    for (const handler of [received, errored, done, gone]) expect(handler).not.toHaveBeenCalled()
    const replacement = MockEventSource.last
    replacement.emit('open')
    replacement.emit('log', JSON.stringify(log))
    replacement.emit('done')
    replacement.emit('gone')
    replacement.error()
    expect(received).toHaveBeenCalledExactlyOnceWith(log)
    for (const handler of [errored, done, gone]) expect(handler).toHaveBeenCalledTimes(1)
    close()
  })

  it.each([false, true])('never reconnects or delivers events after close with an initial open=%s', opened => {
    const received = vi.fn()
    const onOpen = vi.fn()
    const close = streamLogs('ctx', 'shop', 'Pod', 'shop-0', {}, { log: received, open: onOpen })
    const es = MockEventSource.last
    if (opened) es.emit('open')
    close()
    onOpen.mockClear()
    es.emit('open')
    es.emit('log', JSON.stringify({ pod: 'shop-0', line: 'late' }))
    vi.advanceTimersByTime(300_000)
    expect(MockEventSource.count).toBe(1)
    expect(es.closed).toBe(true)
    expect(received).not.toHaveBeenCalled()
    expect(onOpen).not.toHaveBeenCalled()
  })
})

describe('streamNamespaces watchdog', () => {
  it('stays on one connection while pings keep arriving (no false reconnect)', () => {
    const close = streamNamespaces('ctx', { namespaces: () => {} })
    MockEventSource.last.emit('open')
    for (let i = 0; i < 8; i++) {
      vi.advanceTimersByTime(15_000)
      MockEventSource.last.emit('ping')
    }
    expect(MockEventSource.count).toBe(1)
    close()
  })

  it('reconnects exactly once after the staleness window of silence', () => {
    const close = streamNamespaces('ctx', { namespaces: () => {} })
    const first = MockEventSource.last
    first.emit('open')
    vi.advanceTimersByTime(41_000) // past SSE_STALE_MS
    expect(MockEventSource.count).toBe(2)
    expect(first.closed).toBe(true)
    close()
  })

  it('re-attaches handlers on reconnect so data still flows', () => {
    const seen: NamespaceInfo[][] = []
    const close = streamNamespaces('ctx', { namespaces: (l) => seen.push(l) })
    MockEventSource.last.emit('open')
    vi.advanceTimersByTime(41_000)
    MockEventSource.last.emit('namespaces', nsPayload([{ name: 'demo-a', health: 'Healthy' }]))
    expect(seen).toEqual([[{ name: 'demo-a', health: 'Healthy' }]])
    close()
  })

  it('treats domain data as liveness (no reconnect while data flows)', () => {
    const close = streamNamespaces('ctx', { namespaces: () => {} })
    MockEventSource.last.emit('open')
    vi.advanceTimersByTime(30_000)
    MockEventSource.last.emit('namespaces', nsPayload([{ name: 'demo-a', health: 'Progressing' }]))
    vi.advanceTimersByTime(30_000)
    expect(MockEventSource.count).toBe(1)
    close()
  })

  it('stops watching after close (no reconnect once torn down)', () => {
    const close = streamNamespaces('ctx', { namespaces: () => {} })
    MockEventSource.last.emit('open')
    close()
    vi.advanceTimersByTime(120_000)
    expect(MockEventSource.count).toBe(1)
    expect(MockEventSource.instances[0].closed).toBe(true)
  })

  it('ignores a late event from the superseded source (generation guard)', () => {
    const seen: NamespaceInfo[][] = []
    const close = streamNamespaces('ctx', { namespaces: (l) => seen.push(l) })
    const stale = MockEventSource.last
    stale.emit('open')
    vi.advanceTimersByTime(41_000)
    stale.emit('namespaces', nsPayload([{ name: 'ghost', health: 'Degraded' }]))
    expect(seen).toEqual([])
    close()
  })

  it('grows the reconnect backoff on repeated silence and caps it (no runaway)', () => {
    vi.spyOn(Math, 'random').mockReturnValue(0.5) // jitter factor 1.0
    const close = streamNamespaces('ctx', { namespaces: () => {} })
    MockEventSource.last.emit('open')
    // No replacement answers, so the gap grows: 40, 60, 90, 120, 120 s.
    const step = (advance: number, expected: number) => {
      vi.advanceTimersByTime(advance)
      expect(MockEventSource.count).toBe(expected)
    }
    step(40_000, 2)
    step(59_000, 2)
    step(1_000, 3)
    step(89_000, 3)
    step(1_000, 4)
    step(119_000, 4)
    step(1_000, 5)
    step(120_000, 6)
    close()
  })

  it('leaves the staleness backstop armed after a native error', () => {
    const errs: number[] = []
    const close = streamNamespaces('ctx', { namespaces: () => {}, error: () => errs.push(1) })
    MockEventSource.last.emit('open')
    MockEventSource.last.error()
    expect(errs).toEqual([1])
    // EventSource does not retry after an HTTP error, and its own retry can stall.
    vi.advanceTimersByTime(41_000)
    expect(MockEventSource.count).toBe(2)
    close()
  })

  it('ignores a native error from a superseded source (no false offline flip)', () => {
    const errs: number[] = []
    const close = streamNamespaces('ctx', { namespaces: () => {}, error: () => errs.push(1) })
    const stale = MockEventSource.last
    stale.emit('open')
    vi.advanceTimersByTime(41_000)
    stale.error()
    expect(errs).toEqual([])
    close()
  })

  it('re-arms the grace window on tab refocus instead of reconnecting immediately', () => {
    Object.defineProperty(document, 'visibilityState', { value: 'visible', configurable: true })
    const close = streamNamespaces('ctx', { namespaces: () => {} })
    MockEventSource.last.emit('open')
    vi.advanceTimersByTime(30_000)
    document.dispatchEvent(new Event('visibilitychange'))
    vi.advanceTimersByTime(30_000) // 60 s in total, but the deadline moved to 70 s
    expect(MockEventSource.count).toBe(1)
    vi.advanceTimersByTime(11_000)
    expect(MockEventSource.count).toBe(2)
    close()
  })

  it('holds no connection while the page waits in the back/forward cache', () => {
    const close = streamNamespaces('ctx', { namespaces: () => {} })
    const first = MockEventSource.last
    first.emit('open')
    window.dispatchEvent(new Event('pagehide'))
    expect(first.closed).toBe(true)
    vi.advanceTimersByTime(120_000)
    expect(MockEventSource.count).toBe(1)

    window.dispatchEvent(Object.assign(new Event('pageshow'), { persisted: true }))
    expect(MockEventSource.count).toBe(2)
    close()
    window.dispatchEvent(Object.assign(new Event('pageshow'), { persisted: true }))
    expect(MockEventSource.count).toBe(2)
  })

  it('stops watching visibility after close (no reconnect, no leaked listener)', () => {
    const close = streamNamespaces('ctx', { namespaces: () => {} })
    MockEventSource.last.emit('open')
    close()
    document.dispatchEvent(new Event('visibilitychange'))
    vi.advanceTimersByTime(120_000)
    expect(MockEventSource.count).toBe(1)
  })
})

describe('streamGraph watchdog', () => {
  it('reconnects to the same graph stream after the staleness window', () => {
    const close = streamGraph('ctx', 'shop', { snapshot: () => {}, patch: () => {} })
    const first = MockEventSource.last
    first.emit('open')
    vi.advanceTimersByTime(41_000)
    expect(MockEventSource.count).toBe(2)
    expect(MockEventSource.last.url).toBe(first.url)
    close()
  })

  it('treats graph data as liveness', () => {
    const close = streamGraph('ctx', 'shop', { snapshot: () => {}, patch: () => {} })
    MockEventSource.last.emit('open')
    vi.advanceTimersByTime(30_000)
    MockEventSource.last.emit('capacity', '{"nodes":[]}')
    vi.advanceTimersByTime(30_000)
    expect(MockEventSource.count).toBe(1)
    close()
  })

  it('re-attaches every graph handler on reconnect', () => {
    const seen: string[] = []
    const close = streamGraph('ctx', 'shop', {
      snapshot: () => seen.push('snapshot'),
      patch: () => seen.push('patch'),
      summary: () => seen.push('summary'),
      capacity: () => seen.push('capacity'),
      error: () => seen.push('error'),
    })
    MockEventSource.last.emit('open')
    vi.advanceTimersByTime(41_000)
    const replacement = MockEventSource.last
    replacement.emit('snapshot', '{}')
    replacement.emit('patch', '{}')
    replacement.emit('summary', '{}')
    replacement.emit('capacity', '{}')
    replacement.error()
    expect(seen).toEqual(['snapshot', 'patch', 'summary', 'capacity', 'error'])
    close()
  })

  it('stops watching after close', () => {
    const close = streamGraph('ctx', 'shop', { snapshot: () => {}, patch: () => {} })
    const source = MockEventSource.last
    source.emit('open')
    close()
    vi.advanceTimersByTime(120_000)
    expect(MockEventSource.count).toBe(1)
    expect(source.closed).toBe(true)
  })
})
