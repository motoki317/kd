import { createMemo, type Accessor } from 'solid-js'
import type { GraphState } from './graphState'
import { descendantPods } from './loggable'
import { selectionLabel } from './names'
import { hostNodeCapacity } from './resourceBars'
import type { Capacity, KNode } from './types'
import { aggregateWorkloadUsage } from './usageAggregate'

export function createSelectionDetails(deps: {
  selectedId: Accessor<string | null>
  graph: GraphState
  capacity: Accessor<Capacity | null>
  nodes: Accessor<KNode[]>
  // Whether the graph currently reflects the cluster.
  live: Accessor<boolean>
}) {
  const { selectedId, graph, capacity, nodes, live } = deps
  // The Nodes view can select a Pod of another namespace, which only the capacity feed holds.
  const capById = createMemo(() => new Map((capacity()?.nodes ?? []).map((n) => [n.id, n])))
  const selectedNode = createMemo(() => {
    const id = selectedId()
    if (!id) return null
    return graph.nodes[id] ?? capById().get(id) ?? null
  })
  const selectedUsage = createMemo(() => {
    const n = selectedNode()
    return n ? capacity()?.usage?.items[n.id] : undefined
  })
  // Undefined when no Pod has a reading, so the drawer shows no gauge instead of an empty one.
  const selectedWorkloadUsage = createMemo(() => {
    const n = selectedNode()
    if (!n || n.kind === 'Pod' || n.kind === 'Node') return undefined
    return aggregateWorkloadUsage(descendantPods(n.id, nodes()), capacity()?.usage?.items) ?? undefined
  })
  // The scale for the bar of a Pod that sets no request or limit.
  const selectedHostCapacity = createMemo(() => {
    const n = selectedNode()
    if (!n || n.kind !== 'Pod') return undefined
    return hostNodeCapacity(n.host, capacity()?.nodes ?? [])
  })
  // Arrow-key stepping keeps focus on the body, and the drawer is not a live region, so only this
  // tells a screen reader what is selected.
  const selectionAnnouncement = createMemo(() => selectionLabel(selectedNode()))
  // A rollout or a cleanup can delete the resource that the operator is reading. Keep its last
  // state so the drawer can say "deleted" instead of closing.
  let lastResolved: KNode | null = null
  const drawerNode = createMemo(() => {
    const n = selectedNode()
    if (n) {
      lastResolved = n
      return n
    }
    const id = selectedId()
    return id && lastResolved && lastResolved.id === id ? lastResolved : null
  })
  // While a namespace switch loads, the graph is empty: a missing node proves nothing until it is
  // live.
  const selectionDeleted = createMemo(() => live() && !!drawerNode() && !selectedNode())

  return {
    capById,
    selectedNode,
    selectedUsage,
    selectedWorkloadUsage,
    selectedHostCapacity,
    selectionAnnouncement,
    drawerNode,
    selectionDeleted,
  }
}
