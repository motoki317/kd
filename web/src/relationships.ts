import type { EdgeType, KEdge, RelCategory } from './types'

export interface RelCategoryDef {
  id: RelCategory
  label: string
  hint: string
  edges: EdgeType[]
  // Less common, so the toolbar folds it behind "+N more" unless it is active.
  secondary?: boolean
}

// In display order. `scheduledOn` is missing on purpose, because the Nodes view shows Pods by node.
// "Disruption" keeps the id `scheduling` for saved URLs and preferences.
export const REL_CATEGORIES: RelCategoryDef[] = [
  { id: 'ownership', label: 'Ownership', hint: 'Parent→child workload tree (ownerReferences + CRD refs)', edges: ['ownerReference', 'refers'] },
  { id: 'network', label: 'Network', hint: 'Ingress→Service→Pod traffic + the NetworkPolicies that govern pods', edges: ['routes', 'selects', 'governs'] },
  { id: 'volumes', label: 'Volumes', hint: 'Pods and the ConfigMaps/Secrets/PVCs they mount', edges: ['mounts'] },
  { id: 'rbac', label: 'RBAC', hint: 'Bindings → Roles and the ServiceAccounts they grant', edges: ['binds', 'usesServiceAccount'], secondary: true },
  { id: 'scheduling', label: 'Disruption', hint: 'PodDisruptionBudgets → the pods they guard (pod↔node lives in the Nodes view)', edges: ['guards'], secondary: true },
  { id: 'monitoring', label: 'Monitoring', hint: 'ServiceMonitors/VMServiceScrapes → the Services they scrape', edges: ['scrapes'], secondary: true },
]

export const DEFAULT_RELS = (): Set<RelCategory> => new Set<RelCategory>(['ownership'])

const BY_ID = new Map(REL_CATEGORIES.map((c) => [c.id, c]))

const REL_IDS = new Set<string>(REL_CATEGORIES.map((c) => c.id))
// A user who edits a URL by hand types the visible label, and an unknown id is dropped without a
// message.
const REL_ALIASES: Record<string, RelCategory> = { disruption: 'scheduling' }

// null means "not set", so the default applies. An empty string means that the user turned every
// relationship off.
export function parseRels(raw: string | null): Set<RelCategory> | null {
  if (raw === null) return null
  return new Set(
    raw
      .split(',')
      .map((x) => REL_ALIASES[x.toLowerCase()] ?? x.toLowerCase())
      .filter((x): x is RelCategory => REL_IDS.has(x)),
  )
}

// The server sends referrer→referenced (Workflow→WorkflowTemplate), but the tree must show the
// referenced object as the parent.
const REVERSE_EDGES = new Set<EdgeType>(['refers'])

export function activeEdgeTypes(active: ReadonlySet<RelCategory>): Set<EdgeType> {
  const out = new Set<EdgeType>()
  for (const id of active) for (const e of BY_ID.get(id)?.edges ?? []) out.add(e)
  return out
}

export function projectEdges(edges: KEdge[], active: ReadonlySet<RelCategory>): KEdge[] {
  const types = activeEdgeTypes(active)
  const out: KEdge[] = []
  for (const e of edges) {
    if (!types.has(e.type)) continue
    out.push(REVERSE_EDGES.has(e.type) ? { ...e, from: e.to, to: e.from } : e)
  }
  return out
}

export function relCategoriesPresent(edges: KEdge[]): Set<RelCategory> {
  const present = new Set<EdgeType>(edges.map((e) => e.type))
  const out = new Set<RelCategory>()
  for (const c of REL_CATEGORIES) if (c.edges.some((e) => present.has(e))) out.add(c.id)
  return out
}
