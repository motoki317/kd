import { createEffect, createMemo, createProjection, createSignal, onCleanup } from 'solid-js'
import type { PositionedNode } from '../../layout'
import type { GroupBy } from '../../types'

// Departing-node tracking for the topology canvas, lifted from Topology.tsx. Must be called during
// component setup (it registers effects + onCleanup on the calling owner).
export function createExitAnimation(src: {
  layoutNodes: () => PositionedNode[]
  groupBy: () => GroupBy | undefined
}) {
  // Exit animation: when a node drops out of props.nodes, keep its last-known position
  // rendered with a fading-out class for 320ms so the operator sees it leave rather than vanish.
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
    // Collapse pills are synthetic — never play an exit animation when one folds away on expand.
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

  // Render the cards from a projection keyed by id, NOT straight off layout(). layout() is a pure
  // recompute that rebuilds every PositionedNode object each run, so a <For each={layout().nodes}> keyed
  // by object reference tore down and recreated EVERY card on any structural (add/remove) patch — the
  // canvas "flicker" the operator saw (measured: a single pod scaling rebuilt all 45 cards). The
  // projection preserves each surviving card's object identity across recomputes, so <For> keeps its
  // DOM and Solid surgically patches only the changed fields (x/y/health/…) on the cards that actually
  // moved. Empty in the Nodes group-by — its own bar renderer draws there, not these cards.
  const renderNodes = createProjection<PositionedNode[]>(
    () => (src.groupBy() === 'nodes' ? [] : [...src.layoutNodes(), ...exiting()]),
    [],
  )

  return { exitingIds, renderNodes }
}
