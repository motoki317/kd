import { resourceKind } from './api'
import { healthSeverity } from './health'
import { byName } from './layout'
import { nodeMatches } from './search'
import type { Health, KNode } from './types'

// Keep the current node if it survives, so a view switch holds focus. Otherwise adopt the URL's
// selection. `consumedPending` tells the caller to stop restoring it.
export function resolveSelectionOnSnapshot(
  nodes: KNode[],
  keepId: string | null,
  pendingSel: string | null,
  namespace?: string | null,
): { id: string | null; consumedPending: boolean } {
  if (keepId && nodes.some((n) => n.id === keepId)) return { id: keepId, consumedPending: false }
  if (pendingSel) {
    const match = uniqueSelection(nodes, pendingSel, namespace)
    if (match) return { id: match.id, consumedPending: true }
  }
  return { id: null, consumedPending: false }
}

// "Kind/namespace/name" addresses a Pod in the cluster-wide Nodes view, where "Pod/redis" can match
// several namespaces. None of the parts can contain "/".
export function matchSel(n: KNode, sel: string): boolean {
  const parts = sel.split('/')
  const kind = parts[0].includes('.') ? resourceKind(n) : n.kind
  if (kind !== parts[0]) return false
  if (parts.length === 3) return (n.namespace ?? '') === parts[1] && n.name === parts[2]
  return parts.length === 2 && n.name === parts[1]
}

export function uniqueSelection(nodes: KNode[], ref: string, namespace?: string | null): KNode | undefined {
  let match: KNode | undefined
  const implicitScope = ref.split('/').length === 2
  for (const node of nodes) {
    if (implicitScope && namespace && node.namespace && node.namespace !== namespace) continue
    if (!matchSel(node, ref)) continue
    if (match && match.id !== node.id) return undefined
    match = node
  }
  return match
}

// The arrow keys must step through exactly the cards that the filters leave unfaded.
export function navCandidates(
  nodes: KNode[],
  search: string,
  healthFilter: Health | null,
  kindFilter: Set<string> | null = null,
): KNode[] {
  const q = search.trim()
  const matchesAll = (n: KNode) =>
    (!q || nodeMatches(n, q)) &&
    (!healthFilter || n.health === healthFilter) &&
    (!kindFilter || kindFilter.size === 0 || kindFilter.has(n.kind))
  return nodes.filter(matchesAll)
}

// Unhealthy nodes first, so stepping visits the problems before the healthy nodes.
export function orderedForNav(nodes: KNode[]): KNode[] {
  return [...nodes].sort((a, b) => {
    const s = healthSeverity[b.health] - healthSeverity[a.health]
    if (s !== 0) return s
    if (a.kind !== b.kind) return a.kind.localeCompare(b.kind)
    return byName(a, b)
  })
}

export function nextSelection(nodes: KNode[], currentId: string | null, dir: 1 | -1): string | null {
  const ordered = orderedForNav(nodes)
  if (ordered.length === 0) return null
  const idx = currentId ? ordered.findIndex((n) => n.id === currentId) : -1
  if (idx === -1) return dir === 1 ? ordered[0].id : ordered[ordered.length - 1].id
  return ordered[(idx + dir + ordered.length) % ordered.length].id
}
