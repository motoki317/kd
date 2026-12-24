import { createRoot, createSignal } from 'solid-js'
import { createStore } from 'solid-js/store'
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
      graph,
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
      mounted.setSelectedId('pod-uid')
      handlers!.snapshot(snapshot)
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
      handlers!.capacity?.({ nodes: [capacityNode] })
      mounted.setSelectedId(capacityNode.id)
      handlers!.snapshot(snapshot)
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
      mounted.setSelectedId('pod-uid')
      mounted.setSearch('web')
      mounted.setSelectionHistory(['earlier-uid'])
      graphStream.handlers!.error!()

      mounted.reconnect()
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
      mounted.setSelectedId('pod-uid')
      expect(mounted.selectionDeleted()).toBe(false)

      mounted.setSearch('web')
      mounted.setNamespace('team-a')
      expect(mounted.search()).toBe('')
      expect(mounted.selectionDeleted()).toBe(false)

      mounted.setNamespace('shop')
      graphStream.handlers!.snapshot(shop)
      mounted.setSelectedId('pod-uid')
      graphStream.handlers!.patch({ removeNodeIds: ['pod-uid'] })
      expect(mounted.selectionDeleted()).toBe(true)
    } finally {
      mounted.dispose()
    }
  })
})
