import type { Health } from './types'

export interface FadeContext {
  selectedId?: string | null
  // False when a kind filter is active and excludes this kind.
  kindOk: (kind: string) => boolean
  // null when the search box is empty
  matchIds: ReadonlySet<string> | null
  healthFilter?: Health | '' | null
  // null when nothing is selected
  relatedIds: ReadonlySet<string> | null
}

// The order matters. The selected node never fades. A kind filter combines with the rules below it.
// Search comes before health, and health before the selection's relations.
export function isNodeFaded(node: { id: string; health: string; kind: string }, ctx: FadeContext): boolean {
  if (node.id === ctx.selectedId) return false
  if (!ctx.kindOk(node.kind)) return true
  if (ctx.matchIds) return !ctx.matchIds.has(node.id)
  if (ctx.healthFilter) return node.health !== ctx.healthFilter
  return ctx.relatedIds ? !ctx.relatedIds.has(node.id) : false
}
