import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { streamGraph, streamLogs, streamNamespaces, type NamespaceInfo } from './api'
import { FakeWebSocket } from './testing'

const sockets = FakeWebSocket.all

beforeEach(() => {
  vi.useFakeTimers()
  vi.spyOn(Math, 'random').mockReturnValue(0.5) // jitter factor 1
  sockets.length = 0
  vi.stubGlobal('WebSocket', FakeWebSocket)
})
afterEach(() => {
  vi.unstubAllGlobals()
  vi.restoreAllMocks()
  vi.useRealTimers()
})

const shop: NamespaceInfo = { name: 'shop', health: 'Healthy' }

describe('event stream', () => {
  const open = () => {
    const handlers = { namespaces: vi.fn(), error: vi.fn() }
    const close = streamNamespaces('ctx', handlers)
    const first = FakeWebSocket.last
    first.open()
    return { ...handlers, close, first }
  }

  it('connects to the page origin and delivers the data of an event', () => {
    const { namespaces, first, close } = open()
    expect(first.url.href).toBe(`${window.location.origin.replace('http', 'ws')}/api/v1/contexts/ctx/namespaces/stream`)
    first.deliver('namespaces', { namespaces: [shop] })
    expect(namespaces).toHaveBeenCalledExactlyOnceWith([shop])
    close()
  })

  it.each(['ping', 'namespaces'])('stays on one connection while %s events arrive', (event) => {
    const { first, close } = open()
    for (let i = 0; i < 8; i++) {
      vi.advanceTimersByTime(30_000)
      first.deliver(event)
    }
    expect(sockets).toHaveLength(1)
    close()
  })

  // A proxy or NAT can drop a connection without closing it.
  it('replaces a silent connection and ignores its late events', () => {
    const { namespaces, error, first, close } = open()
    vi.advanceTimersByTime(39_999)
    expect(sockets).toHaveLength(1)
    vi.advanceTimersByTime(1)
    expect(sockets).toHaveLength(2)
    expect(first.closed).toBe(true)

    first.deliver('namespaces', { namespaces: [shop] })
    first.drop()
    expect(namespaces).not.toHaveBeenCalled()
    expect(error).not.toHaveBeenCalled()
    FakeWebSocket.last.deliver('namespaces', { namespaces: [shop] })
    expect(namespaces).toHaveBeenCalledTimes(1)
    close()
  })

  it('reconnects after a lost connection, more slowly each time until data arrives', () => {
    const { error, close } = open()
    const retry = (delay: number) => {
      const before = sockets.length
      FakeWebSocket.last.drop()
      vi.advanceTimersByTime(delay - 1)
      expect(sockets).toHaveLength(before)
      vi.advanceTimersByTime(1)
      expect(sockets).toHaveLength(before + 1)
    }
    for (const delay of [3_000, 6_000, 12_000, 24_000, 30_000, 30_000]) retry(delay)
    expect(error).toHaveBeenCalledTimes(6)
    FakeWebSocket.last.deliver('ping')
    retry(3_000)
    close()
  })

  it('gives a suspended tab time to recover after refocus', () => {
    const { close } = open()
    vi.advanceTimersByTime(30_000)
    document.dispatchEvent(new Event('visibilitychange'))
    vi.advanceTimersByTime(39_999)
    expect(sockets).toHaveLength(1)
    vi.advanceTimersByTime(1)
    expect(sockets).toHaveLength(2)
    close()
  })

  it('does not delay a pending retry on refocus', () => {
    const { first, close } = open()
    first.drop()
    document.dispatchEvent(new Event('visibilitychange'))
    vi.advanceTimersByTime(3_000)
    expect(sockets).toHaveLength(2)
    close()
  })

  it('stays closed', () => {
    const { namespaces, error, first, close } = open()
    close()
    expect(first.closed).toBe(true)
    first.deliver('namespaces', { namespaces: [shop] })
    first.drop()
    document.dispatchEvent(new Event('visibilitychange'))
    vi.advanceTimersByTime(300_000)
    expect(sockets).toHaveLength(1)
    expect(namespaces).not.toHaveBeenCalled()
    expect(error).not.toHaveBeenCalled()
  })
})

it('passes every graph event to its handler', () => {
  const handlers = { snapshot: vi.fn(), patch: vi.fn(), summary: vi.fn(), capacity: vi.fn() }
  const close = streamGraph('ctx', 'shop', handlers)
  for (const [event, handler] of Object.entries(handlers)) {
    FakeWebSocket.last.deliver(event, { event })
    expect(handler).toHaveBeenCalledExactlyOnceWith({ event })
  }
  close()
})

it('passes every log event to its handler and reports each connection', () => {
  const handlers = { log: vi.fn(), done: vi.fn(), gone: vi.fn(), open: vi.fn(), error: vi.fn() }
  const close = streamLogs('ctx', 'shop', 'Pod', 'web-1', { container: '__all__', tailLines: 200, previous: true }, handlers)
  const first = FakeWebSocket.last
  expect(Object.fromEntries(first.url.searchParams)).toEqual({
    container: '__all__', tailLines: '200', previous: 'true', follow: 'false', timestamps: 'true',
  })
  first.open()
  const line = { pod: 'web-1', container: 'app', line: 'ready' }
  first.deliver('log', line)
  first.deliver('done')
  first.deliver('gone')
  first.drop()
  vi.advanceTimersByTime(3_000)
  FakeWebSocket.last.open()
  expect(FakeWebSocket.last.url.href).toBe(first.url.href)
  expect(handlers.log).toHaveBeenCalledExactlyOnceWith(line)
  for (const once of [handlers.done, handlers.gone, handlers.error]) expect(once).toHaveBeenCalledTimes(1)
  expect(handlers.open).toHaveBeenCalledTimes(2)
  close()
})
