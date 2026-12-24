import { healthSeverity } from './health'
import { CLUSTER_SCOPE, type NamespaceInfo } from './api'
import type { Health } from './types'

// Show this instead of the raw name, or `__cluster__` appears in the UI.
export function namespaceLabel(ns: string): string {
  return ns === CLUSTER_SCOPE ? '[cluster]' : ns
}

// Not the order of the sidebar, which is alphabetical so that rows do not move.
export function compareNamespaces(a: NamespaceInfo, b: NamespaceInfo): number {
  return (
    healthSeverity[b.health] - healthSeverity[a.health] ||
    (b.nonReady ?? 0) - (a.nonReady ?? 0) ||
    a.name.localeCompare(b.name)
  )
}

// The cluster scope is not a namespace, so kd never opens it by itself.
export function mostTroubled(list: NamespaceInfo[]): NamespaceInfo | undefined {
  const eligible = list.filter((n) => n.name !== CLUSTER_SCOPE)
  return eligible.length ? [...eligible].sort(compareNamespaces)[0] : undefined
}

// Must use the threshold of the sidebar's trouble badge, or the count and the jump disagree.
export function troubledNamespaces(list: NamespaceInfo[]): NamespaceInfo[] {
  return list
    .filter((n) => n.name !== CLUSTER_SCOPE && healthSeverity[n.health] >= healthSeverity.Progressing)
    .sort(compareNamespaces)
}

// `gen` and `ctx` limit how long the value counts. See mergeNamespaceHealth.
export interface LiveHealth {
  health: Health
  nonReady?: number
  gen: number
  ctx: string
}

// A live value wins only for the current context and only until the next list arrives. Leaving a
// namespace does not advance `pollGen`, so its row keeps the live value.
export function mergeNamespaceHealth(
  list: NamespaceInfo[],
  liveByNs: Record<string, LiveHealth>,
  pollGen: number,
  currentCtx: string | null,
): NamespaceInfo[] {
  return list.map((n) => {
    const live = liveByNs[n.name]
    return live && live.ctx === currentCtx && live.gen >= pollGen
      ? { ...n, health: live.health, nonReady: live.nonReady }
      : n
  })
}

// `notify` asks for the "couldn't open" notice.
export interface NsPick {
  name: string
  notify: boolean
}

// Returns null to keep the current namespace, also across a context switch, so that one namespace
// can be compared between clusters. If it is missing after a switch, that is normal and needs no
// notice. If it is missing in the context that the link named, the user needs to know why. `list`
// must not be empty, but it can contain only the cluster scope, hence `?? list[0]`.
export function decideNamespacePick(
  list: NamespaceInfo[],
  currentNs: string | null,
  currentCtx: string | null,
  resolvedCtx: string | null,
): NsPick | null {
  if (list.some((n) => n.name === currentNs)) return null
  const switching = resolvedCtx !== null && resolvedCtx !== currentCtx
  return { name: (mostTroubled(list) ?? list[0]).name, notify: !switching }
}

// The next one after the current namespace, so that repeated clicks reach all of them.
export function nextTroubled(list: NamespaceInfo[], currentName: string | null): NamespaceInfo | undefined {
  const troubled = troubledNamespaces(list)
  if (troubled.length === 0) return undefined
  const idx = troubled.findIndex((n) => n.name === currentName)
  return troubled[(idx + 1) % troubled.length] // idx is -1 when the current namespace is healthy, which gives the worst one
}
