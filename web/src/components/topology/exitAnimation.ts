import { createEffect, createMemo, createProjection, createSignal, onCleanup } from 'solid-js'
import type { PositionedNode } from '../../layout'
import type { GroupBy } from '../../types'

export function createExitAnimation(src: {
  layoutNodes: () => PositionedNode[]
  groupBy: () => GroupBy | undefined
}) {
  // Derived, so a departing card moves from the layout to this list in one update and keeps its DOM.
  let prevPositioned: PositionedNode[] = []
  let prevGroupBy: GroupBy | undefined
  const [exiting, setExiting] = createSignal<PositionedNode[]>((prev = []) => {
    // Another grouping lays out other nodes at other places, so a node missing from it has not left.
    if (src.groupBy() !== prevGroupBy) {
      prevGroupBy = src.groupBy()
      prevPositioned = []
    }
    const cur = src.layoutNodes()
    const known = new Set([...cur, ...prev].map((n) => n.id))
    // A pill that disappears on expand has not left the cluster.
    const removed = prevPositioned.filter((n) => !known.has(n.id) && !n.collapse)
    prevPositioned = cur
    return removed.length > 0 ? [...prev, ...removed] : prev
  })
  const exitTimers = new Map<string, number>()
  createEffect(exiting, (nodes) => {
    for (const { id } of nodes) {
      if (exitTimers.has(id)) continue
      const t = window.setTimeout(() => {
        setExiting((prev) => prev.filter((p) => p.id !== id))
        exitTimers.delete(id)
      }, 320)
      exitTimers.set(id, t)
    }
  })
  onCleanup(() => {
    for (const t of exitTimers.values()) clearTimeout(t)
  })
  const exitingIds = createMemo(() => new Set(exiting().map((n) => n.id)))

  // layout() builds new node objects on every run. The projection keeps each card's identity, so <For>
  // reuses its DOM and a patch does not make the canvas flicker.
  const renderNodes = createProjection<PositionedNode[]>(
    () => (src.groupBy() === 'nodes' ? [] : [...src.layoutNodes(), ...exiting()]),
    [],
  )

  return { exitingIds, renderNodes }
}
