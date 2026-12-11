import { resourceKind } from './api'
import { healthSeverity } from './health'
import { byName } from './layout'
import { nodeMatches } from './search'
import type { Health, KNode } from './types'

// resolveSelectionOnSnapshot decides what is selected when a fresh graph snapshot arrives (a
// namespace/view switch, or first load). It keeps the current selection if its node is still present
// — so switching views holds focus on the same resource — else adopts a URL-seeded "Kind/name"
// deep-link once that node is present, else selects nothing. Returns whether the deep-link was
// consumed so the caller can stop trying to restore it. The caller resolves this from the snapshot's
// own node list before mutating its store, so the result is authoritative over any reactive restore.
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

// matchSel tests a node against a deep-link selection ref. The bare "Kind/name" form is unique within
// a namespace-scoped graph; the three-part "Kind/namespace/name" form addresses a pod selected in the
// cluster-wide Nodes view — where the canvas pulls pods from every namespace, so "Pod/redis" alone
// could mean any team's redis (and isn't even present in the scope's own graph). Names/kinds/namespaces
// are DNS labels (no "/"), so the split is unambiguous. The two-part form stays back-compatible.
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

// navCandidates is the set keyboard stepping (j/k) walks through. When ANY filter is active,
// navigation is scoped to what's spotlighted — so "filter to Degraded, then step" visits only the
// degraded nodes — matching the topology's compose-all-filters fade. With no filter, every node
// is a candidate. Kinds compose with the others; otherwise keyboard navigation can ignore
// the kind filter, which let j/k drift off the spotlighted set).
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

// Stable ordering for keyboard navigation: most attention-worthy first (so stepping through the
// graph walks the problems before the healthy nodes), then kind, then name as tie-breakers.
export function orderedForNav(nodes: KNode[]): KNode[] {
  return [...nodes].sort((a, b) => {
    const s = healthSeverity[b.health] - healthSeverity[a.health]
    if (s !== 0) return s
    if (a.kind !== b.kind) return a.kind.localeCompare(b.kind)
    return byName(a, b)
  })
}

// nextSelection returns the node id to select when stepping by `dir` (+1 next, -1 previous) from
// the current selection. With nothing selected, forward lands on the first (most troubled) node and
// backward on the last, so the very first keypress is useful. Stepping wraps around the ends.
// Returns null only for an empty graph.
export function nextSelection(nodes: KNode[], currentId: string | null, dir: 1 | -1): string | null {
  const ordered = orderedForNav(nodes)
  if (ordered.length === 0) return null
  const idx = currentId ? ordered.findIndex((n) => n.id === currentId) : -1
  if (idx === -1) return dir === 1 ? ordered[0].id : ordered[ordered.length - 1].id
  return ordered[(idx + dir + ordered.length) % ordered.length].id
}
