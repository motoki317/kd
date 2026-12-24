import { createRoot, createSignal, createStore, flush } from 'solid-js'
import { afterEach, describe, expect, it, vi } from 'vitest'
import type { GraphStreamHandlers } from './api'
import type { ConnState } from './clusterSession'
import { emptyState } from './graphState'
import { createGraphSubscription } from './graphSubscription'
import { createSelectionDetails } from './selection'
import type { Capacity, Health, KGraph } from './types'

const graphStream = vi.hoisted(() => ({ handlers: null as GraphStreamHandlers | null }))

vi.mock('./api', () => ({
  streamGraph: vi.fn((_ctx: string, _ns: string, handlers: GraphStreamHandlers) => {
    graphStream.handlers = handlers
    return () => {}
  }),
}))

afterEach(() => {
  graphStream.handlers = null
  vi.clearAllMocks()
})

function mountSubscription() {
  return createRoot((dispose) => {
    const [ctx] = createSignal<string | null>('ctx')
    const [namespace, setNamespace] = createSignal<string | null>('shop')
    const [selectedId, setSelectedId] = createSignal<string | null>(null)
    const [search, setSearch] = createSignal('')
    const [, setHealthFilter] = createSignal<Health | null>(null)
    const [, setKindFilter] = createSignal(new Set<string>())
    const [selectionHistory, setSelectionHistory] = createSignal<string[]>([])
    const [graph, setGraph] = createStore(emptyState())
    const [capacity, setCapacity] = createSignal<Capacity | null>(null)
    const [connState, setConnState] = createSignal<ConnState>('connecting')

    const { selectionDeleted } = createSelectionDetails({
      selectedId,
      graph,
      capacity,
      nodes: () => Object.values(graph.nodes),
      live: () => connState() === 'live',
    })
    const { setReconnectTick } = createGraphSubscription({
      ctx,
      namespace,
      selectedId,
      setSelectedId,
      setSearch,
      setHealthFilter,
      setKindFilter,
      setSelectionHistory,
      setGraph,
      recordSummary: () => {},
      capacity,
      setCapacity,
      connState,
      setConnState,
      refetchContexts: () => {},
      pendingSel: () => null,
      clearPendingSel: () => {},
    })

    return {
      dispose,
      graph,
      setNamespace,
      selectedId,
      setSelectedId,
      search,
      setSearch,
      selectionHistory,
      setSelectionHistory,
      selectionDeleted,
      reconnect: () => setReconnectTick((n) => n + 1),
    }
  })
}

describe('createGraphSubscription', () => {
  it('keeps both patches when two arrive before an update is drawn', async () => {
    const mounted = mountSubscription()
    try {
      await Promise.resolve()
      const pod = (id: string) => ({ id, kind: 'Pod', name: id, namespace: 'shop', health: 'Healthy' as const })
      graphStream.handlers!.patch({ upsertNodes: [pod('web-a')] })
      graphStream.handlers!.patch({ upsertNodes: [pod('web-b')] })
      flush()
      expect(Object.keys(mounted.graph.nodes)).toEqual(['web-a', 'web-b'])
    } finally {
      mounted.dispose()
    }
  })

  it('preserves a selection made after the initial snapshot when a replacement snapshot arrives', async () => {
    const mounted = mountSubscription()

    try {
      await Promise.resolve()
      const handlers = graphStream.handlers
      expect(handlers).not.toBeNull()
      const snapshot: KGraph = {
        nodes: [{ id: 'pod-uid', kind: 'Pod', name: 'web-a', namespace: 'shop', health: 'Healthy' }],
        edges: [],
      }
      handlers!.snapshot(snapshot)
      flush()
      mounted.setSelectedId('pod-uid')
      flush()
      handlers!.snapshot(snapshot)
      flush()
      expect(mounted.selectedId()).toBe('pod-uid')
    } finally {
      mounted.dispose()
    }
  })

  it('preserves a capacity-only selection when a replacement graph snapshot arrives', async () => {
    const mounted = mountSubscription()

    try {
      await Promise.resolve()
      const handlers = graphStream.handlers
      expect(handlers).not.toBeNull()
      const snapshot: KGraph = { nodes: [], edges: [] }
      const capacityNode = {
        id: 'other-pod-uid',
        kind: 'Pod',
        name: 'api-b',
        namespace: 'team-b',
        health: 'Healthy' as const,
      }
      handlers!.snapshot(snapshot)
      flush()
      handlers!.capacity?.({ nodes: [capacityNode] })
      mounted.setSelectedId(capacityNode.id)
      flush()
      handlers!.snapshot(snapshot)
      flush()
      expect(mounted.selectedId()).toBe(capacityNode.id)
    } finally {
      mounted.dispose()
    }
  })

  const shop: KGraph = {
    nodes: [{ id: 'pod-uid', kind: 'Pod', name: 'web-a', namespace: 'shop', health: 'Healthy' }],
    edges: [],
  }

  it('keeps the selection, search and history through a manual reconnect', async () => {
    const mounted = mountSubscription()

    try {
      await Promise.resolve()
      graphStream.handlers!.snapshot(shop)
      flush()
      mounted.setSelectedId('pod-uid')
      flush()
      mounted.setSearch('web')
      flush()
      mounted.setSelectionHistory(['earlier-uid'])
      flush()
      graphStream.handlers!.error!()
      flush()

      mounted.reconnect()
      flush()
      expect(mounted.selectedId()).toBe('pod-uid')
      expect(mounted.search()).toBe('web')
      expect(mounted.selectionHistory()).toEqual(['earlier-uid'])
      expect(mounted.selectionDeleted()).toBe(false)
    } finally {
      mounted.dispose()
    }
  })

  it('reports a deletion only from a live graph, not while a namespace switch loads', async () => {
    const mounted = mountSubscription()

    try {
      await Promise.resolve()
      graphStream.handlers!.snapshot(shop)
      flush()
      mounted.setSelectedId('pod-uid')
      flush()
      expect(mounted.selectionDeleted()).toBe(false)

      mounted.setSearch('web')
      flush()
      mounted.setNamespace('team-a')
      flush()
      expect(mounted.search()).toBe('')
      expect(mounted.selectionDeleted()).toBe(false)

      mounted.setNamespace('shop')
      flush()
      graphStream.handlers!.snapshot(shop)
      flush()
      mounted.setSelectedId('pod-uid')
      flush()
      graphStream.handlers!.patch({ removeNodeIds: ['pod-uid'] })
      flush()
      expect(mounted.selectionDeleted()).toBe(true)
    } finally {
      mounted.dispose()
    }
  })
})
