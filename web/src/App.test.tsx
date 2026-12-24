import { cleanup, fireEvent, render, waitFor } from '@solidjs/testing-library'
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
    expect(selection()).toBeNull()

    streams.graph!.patch({ upsertNodes: [pod('shop', 'web')] })
    expect(selection()).toBe('Pod/web')
  })

  it('forgets an unresolved link once the operator selects something else', async () => {
    const { container } = await openLink('ns=shop&sel=Pod/web&orphans=1')
    streams.graph!.snapshot({ nodes: [pod('shop', 'api')], edges: [] })
    fireEvent.click(container.querySelector('g.node')!)
    expect(selection()).toBe('Pod/api')

    streams.graph!.patch({ upsertNodes: [pod('shop', 'web')] })
    expect(selection()).toBe('Pod/api')
  })

  it('forgets an unresolved link when the operator switches namespace', async () => {
    const { getByText } = await openLink('ns=shop&sel=Pod/web&orphans=1')
    streams.graph!.snapshot({ nodes: [pod('shop', 'api')], edges: [] })
    fireEvent.click(getByText('team-a'))
    streams.graph!.snapshot({ nodes: [pod('team-a', 'web')], edges: [] })

    expect(selection()).toBeNull()
  })
})
