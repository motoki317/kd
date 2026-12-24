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

// The selected node never fades. The kind, search and health filters combine, and with any of them
// active the selection's relations do not count.
export function isNodeFaded(node: { id: string; health: string; kind: string }, ctx: FadeContext): boolean {
  if (node.id === ctx.selectedId) return false
  if (!ctx.kindOk(node.kind)) return true
  if (ctx.healthFilter && node.health !== ctx.healthFilter) return true
  if (ctx.matchIds) return !ctx.matchIds.has(node.id)
  if (ctx.healthFilter) return false
  return ctx.relatedIds ? !ctx.relatedIds.has(node.id) : false
}
