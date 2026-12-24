import { createEffect, createSignal, type Setter } from 'solid-js'
import type { PositionedNode } from '../../layout'

export function createExpandedClusters() {
  const [expandedClusters, setExpandedClusters] = createSignal<ReadonlySet<string>>(new Set())
  const toggleCluster = (key: string) =>
    setExpandedClusters((s) => {
      const next = new Set(s)
      next.has(key) ? next.delete(key) : next.add(key)
      return next
    })
  return { expandedClusters, setExpandedClusters, toggleCluster }
}

// Keyboard navigation and deep links can select a node inside a fold. Expand only the fold that
// holds it, so that selecting a hub does not unfold every sibling.
export function autoExpandSelection(src: {
  selectedId: () => string | null
  layoutNodes: () => PositionedNode[]
  setExpandedClusters: Setter<ReadonlySet<string>>
}) {
  createEffect(
    () => {
      const id = src.selectedId()
      const nodes = src.layoutNodes()
      if (!id || nodes.some((n) => n.id === id && !n.collapse)) return
      return nodes.find(
        ({ collapse }) =>
          collapse?.hidden.some((h) => h.id === id) || collapse?.hiddenDescendants?.some((h) => h.id === id),
      )?.collapse?.key
    },
    (key) => {
      if (key) src.setExpandedClusters((s) => (s.has(key) ? s : new Set(s).add(key)))
    },
  )
}
