import { createEffect, createSignal, reconcile, snapshot, untrack, type Accessor, type Setter, type StoreSetter } from 'solid-js'
import { streamGraph, type NamespaceSummary } from './api'
import type { ConnState } from './clusterSession'
import { applyPatch, emptyState, fromSnapshot, type GraphState } from './graphState'
import { resolveSelectionOnSnapshot } from './nav'
import type { Capacity, Health } from './types'

export function createGraphSubscription(deps: {
  ctx: Accessor<string | null>
  namespace: Accessor<string | null>
  selectedId: Accessor<string | null>
  setSelectedId: Setter<string | null>
  setSearch: Setter<string>
  setHealthFilter: Setter<Health | null>
  setKindFilter: Setter<Set<string>>
  setSelectionHistory: Setter<string[]>
  setGraph: StoreSetter<GraphState>
  // Takes the context and namespace that the stream was opened for, so a late event cannot update
  // the wrong entry.
  recordSummary: (ctx: string, ns: string, s: NamespaceSummary) => void
  capacity: Accessor<Capacity | null>
  setCapacity: Setter<Capacity | null>
  connState: Accessor<ConnState>
  setConnState: Setter<ConnState>
  onLiveData?: () => void
  refetchContexts: () => void
  pendingSel: () => string | null
  clearPendingSel: () => void
}) {
  const {
    ctx,
    namespace,
    selectedId,
    setSelectedId,
    setSearch,
    setHealthFilter,
    setKindFilter,
    setSelectionHistory,
    setGraph,
    recordSummary,
    capacity,
    setCapacity,
    connState,
    setConnState,
    onLiveData,
    refetchContexts,
    pendingSel,
    clearPendingSel,
  } = deps

  // The next automatic retry can be 30 s away. The operator can reconnect from the offline pill.
  const [reconnectTick, setReconnectTick] = createSignal(0)

  // Grouping and relationship filters are not dependencies: the client applies them to the full
  // graph. A manual reconnect keeps the graph, selection, and filters until the new snapshot
  // arrives.
  let lastScope: { ctx: string; ns: string } | null = null
  createEffect(() => [ctx(), namespace(), reconnectTick()] as const, ([c, ns]) => {
    if (!c || !ns) return
    // Clear the selection now: if the new cluster never answers, the drawer would claim that the
    // resource was deleted.
    const ctxChanged = lastScope !== null && lastScope.ctx !== c
    const scopeChanged = ctxChanged || (lastScope !== null && lastScope.ns !== ns)
    lastScope = { ctx: c, ns }
    if (ctxChanged) setSelectedId(null)
    if (scopeChanged) {
      // A stale search/health/kind filter would fade the whole new graph.
      setSearch('')
      setHealthFilter(null)
      setKindFilter(new Set<string>())
      setSelectionHistory([])
      setGraph(reconcile(emptyState()))
      setCapacity(null)
    }
    setConnState('connecting')
    return streamGraph(c, ns, {
      snapshot: (g) => {
        // Read the selection for every snapshot, because the stream can reconnect
        // inside this closure. Capacity nodes count too: the Nodes view can select a Pod of another
        // namespace.
        const selectionNodes = g.nodes.concat(untrack(capacity)?.nodes ?? [])
        const sel = resolveSelectionOnSnapshot(selectionNodes, untrack(selectedId), pendingSel(), ns)
        if (sel.consumedPending) clearPendingSel()
        setGraph(reconcile(fromSnapshot(g)))
        setConnState('live')
        setSelectedId(sel.id)
        onLiveData?.()
      },
      patch: (p) => {
        setGraph((draft) => reconcile(applyPatch(snapshot(draft), p))(draft))
        onLiveData?.()
      },
      summary: (s) => recordSummary(c, ns, s),
      capacity: (c) => setCapacity(c),
      apiDown: (down) => setConnState(down ? 'stale' : 'live'),
      error: () => {
        // The server learns the context's error only now, so fetch it for the offline message. Only
        // on the transition, because the stream retries again and again.
        if (connState() !== 'offline') refetchContexts()
        setConnState('offline')
      },
    })
  })

  return { setReconnectTick }
}
