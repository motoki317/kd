import { cleanup, fireEvent, render, waitFor } from './testing'
import { flush } from 'solid-js'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import type { GraphStreamHandlers, NamespacesStreamHandlers } from './api'
import App from './App'

const streams = vi.hoisted(() => ({
  graph: null as GraphStreamHandlers | null,
  namespaces: null as NamespacesStreamHandlers | null,
}))

vi.mock('./api', async (importOriginal) => ({
  ...(await importOriginal<typeof import('./api')>()),
  fetchContexts: async () => ({ enabled: false, default: 'test', contexts: [{ name: 'test', status: 'ready' }], build: { version: '', commit: '' } }),
  fetchKinds: async () => ({}),
  streamNamespaces: (_ctx: string, handlers: NamespacesStreamHandlers) => {
    streams.namespaces = handlers
    return () => {}
  },
  streamGraph: (_ctx: string, _ns: string, handlers: GraphStreamHandlers) => {
    streams.graph = handlers
    return () => {}
  },
}))

const pod = (namespace: string, name: string) => ({ id: `${namespace}-${name}`, kind: 'Pod', name, namespace, health: 'Healthy' as const })
const selection = () => new URLSearchParams(location.search).get('sel')

async function openLink(query: string) {
  history.replaceState(null, '', `/?${query}`)
  const view = render(() => <App />)
  await waitFor(() => expect(streams.graph).not.toBeNull())
  streams.namespaces!.namespaces([{ name: 'shop', health: 'Healthy' }, { name: 'team-a', health: 'Healthy' }])
  flush()
  return view
}

beforeEach(() => {
  Element.prototype.scrollIntoView = () => {} // jsdom has none
  streams.graph = null
  streams.namespaces = null
})

afterEach(() => {
  cleanup()
  localStorage.clear()
  history.replaceState(null, '', '/')
})

describe('App selection link', () => {
  it('selects the linked resource when it appears', async () => {
    await openLink('ns=shop&sel=Pod/web&orphans=1')
    streams.graph!.snapshot({ nodes: [pod('shop', 'api')], edges: [] })
    flush()
    expect(selection()).toBeNull()

    streams.graph!.patch({ upsertNodes: [pod('shop', 'web')] })
    flush()
    expect(selection()).toBe('Pod/web')
  })

  it('forgets an unresolved link once the operator selects something else', async () => {
    const { container } = await openLink('ns=shop&sel=Pod/web&orphans=1')
    streams.graph!.snapshot({ nodes: [pod('shop', 'api')], edges: [] })
    flush()
    fireEvent.click(container.querySelector('g.node')!)
    expect(selection()).toBe('Pod/api')

    streams.graph!.patch({ upsertNodes: [pod('shop', 'web')] })
    flush()
    expect(selection()).toBe('Pod/api')
  })

  it('forgets an unresolved link when the operator switches namespace', async () => {
    const { getByText } = await openLink('ns=shop&sel=Pod/web&orphans=1')
    streams.graph!.snapshot({ nodes: [pod('shop', 'api')], edges: [] })
    flush()
    fireEvent.click(getByText('team-a'))
    streams.graph!.snapshot({ nodes: [pod('team-a', 'web')], edges: [] })
    flush()

    expect(selection()).toBeNull()
  })
})

it('stays usable and writes the last view when the browser limits URL changes', async () => {
  const { container } = await openLink('ns=shop&orphans=1')
  streams.graph!.snapshot({ nodes: [pod('shop', 'api')], edges: [] })
  flush()
  vi.useFakeTimers()
  const limited = vi.spyOn(history, 'replaceState').mockImplementation(() => {
    throw new DOMException('Too many calls', 'SecurityError')
  })
  try {
    fireEvent.click(container.querySelector('g.node')!)
    vi.advanceTimersByTime(300) // a single click selects only once it cannot become a double click
    flush()
    expect(container.querySelector('g.node.selected')).not.toBeNull()
    expect(selection()).toBeNull()

    limited.mockRestore()
    vi.advanceTimersByTime(1000)
    expect(selection()).toBe('Pod/api')
  } finally {
    vi.useRealTimers()
    vi.restoreAllMocks()
  }
})

it('pings the live dot on the first data after a reconnect', async () => {
  const { container } = await openLink('ns=shop')
  let now = 5000
  const clock = vi.spyOn(performance, 'now').mockImplementation(() => now)
  const snapshot = async () => {
    streams.graph!.snapshot({ nodes: [], edges: [] })
    flush()
    await Promise.resolve()
  }
  await snapshot()
  streams.graph!.error!()
  flush()
  expect(container.querySelector('.conn-retry')).not.toBeNull()

  now += 5000
  await snapshot()
  expect(container.querySelector('.conn')?.className).toContain('conn-ping')
  clock.mockRestore()
})

it('says that the cluster is unreachable and keeps the last graph', async () => {
  const { container } = await openLink('ns=shop&orphans=1')
  const pill = () => container.querySelector('.conn')?.textContent
  streams.graph!.snapshot({ nodes: [pod('shop', 'api')], edges: [] })
  streams.graph!.apiDown!(true)
  flush()
  expect(pill()).toBe('cluster unreachable')
  expect(container.querySelector('.topology')?.textContent).toContain('api')

  streams.graph!.apiDown!(false)
  flush()
  expect(pill()).toBe('live')
})

it('keeps the selection when the arrow keys move inside a toolbar', async () => {
  const { container, getByRole } = await openLink('ns=shop&orphans=1')
  streams.graph!.snapshot({ nodes: [pod('shop', 'api'), pod('shop', 'web')], edges: [] })
  flush()
  fireEvent.keyDown(getByRole('radio', { name: 'Relationship' }), { key: 'ArrowDown' })
  flush()
  expect(getByRole('radio', { name: 'Nodes' }).getAttribute('aria-checked')).toBe('true')
  expect(selection()).toBeNull()

  fireEvent.keyDown(container, { key: 'ArrowDown' })
  flush()
  expect(selection()).toBe('Pod/api')
})
