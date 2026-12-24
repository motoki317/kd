import { createRoot, createSignal, flush } from 'solid-js'
import { afterEach, describe, expect, it, vi } from 'vitest'
import type { ContextsResponse, NamespacesStreamHandlers } from './api'
import { createClusterSession } from './clusterSession'
import type { GroupBy, KNode, RelCategory } from './types'
import { createUrlSync } from './urlState'

const api = vi.hoisted(() => ({
  fetchContexts: vi.fn(),
  namespaces: null as NamespacesStreamHandlers | null,
}))

vi.mock('./api', async (importOriginal) => ({
  ...(await importOriginal<typeof import('./api')>()),
  fetchContexts: api.fetchContexts,
  fetchKinds: async () => ({}),
  streamNamespaces: (_ctx: string, handlers: NamespacesStreamHandlers) => {
    api.namespaces = handlers
    return () => {}
  },
}))

const contexts: ContextsResponse = {
  enabled: true,
  default: 'staging',
  contexts: [
    { name: 'staging', status: 'ready' },
    { name: 'prod', status: 'ready' },
  ],
  build: { version: 'v0.0.0', commit: '' },
}

const settle = () => new Promise((resolve) => setTimeout(resolve))

async function mountSession(initialCtx: string | null) {
  const mounted = createRoot((dispose) => {
    const [ctx, setCtx] = createSignal(initialCtx)
    const [namespace, setNamespace] = createSignal<string | null>(null)
    const session = createClusterSession({ ctx, setCtx, namespace, setNamespace })
    createUrlSync({
      ctx,
      contextsInfo: session.contextsInfo,
      namespace,
      groupBy: () => 'relationship' as GroupBy,
      relFilter: () => new Set<RelCategory>(['ownership']),
      capResource: () => 'cpu',
      showOrphaned: () => false,
      kindFilter: () => new Set<string>(),
      selectedNode: () => null as KNode | null,
    })
    return { dispose, setCtx, ...session }
  })
  await settle()
  return mounted
}

const urlCtx = () => new URLSearchParams(location.search).get('ctx')

let session: Awaited<ReturnType<typeof mountSession>>
afterEach(() => {
  session.dispose()
  api.fetchContexts.mockReset()
  history.replaceState(null, '', '/')
})

describe('createClusterSession', () => {
  it('keeps the contexts and the ctx link when a refetch fails', async () => {
    api.fetchContexts.mockResolvedValueOnce(contexts).mockRejectedValueOnce(new Error('down'))
    session = await mountSession('prod')
    session.refetchContexts()
    flush()
    await settle()

    expect(session.contextsInfo()).toEqual(contexts)
    expect(urlCtx()).toBe('prod')
  })

  it('keeps the ctx link when the first contexts fetch fails', async () => {
    api.fetchContexts.mockRejectedValueOnce(new Error('down'))
    session = await mountSession('prod')

    expect(urlCtx()).toBe('prod')
  })

  it('leaves ctx out of the link when the server has no switcher', async () => {
    api.fetchContexts.mockResolvedValueOnce({ ...contexts, enabled: false })
    session = await mountSession('prod')

    expect(urlCtx()).toBeNull()
  })

  it('stays live when a contexts refetch fails after the graph stream recovered', async () => {
    api.fetchContexts.mockResolvedValueOnce(contexts).mockRejectedValueOnce(new Error('down'))
    session = await mountSession('prod')
    session.refetchContexts()
    flush()
    session.setConnState('live')
    flush()
    await settle()

    expect(session.connState()).toBe('live')
  })

  it('keeps the namespace list through a dropped stream and a manual reconnect', async () => {
    api.fetchContexts.mockResolvedValue(contexts)
    session = await mountSession('prod')
    const list = [{ name: 'shop', health: 'Degraded' as const, nonReady: 1 }]
    api.namespaces!.namespaces(list)
    flush()

    api.namespaces!.error!()
    flush()
    expect(session.mergedNamespaces()).toEqual(list)
    session.refetchNamespaces()
    flush()
    expect(session.mergedNamespaces()).toEqual(list)

    session.setCtx('staging')
    flush()
    expect(session.mergedNamespaces()).toEqual([])
  })
})
