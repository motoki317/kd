import type { ContainerUsage, KNode, Resources, ResourceUsage } from './types'

// What a hidden legend item subtracts from the workload's totals.
export interface SegBounds {
  reqCpu?: number
  reqMem?: number
  limCpu?: number
  limMem?: number
}
interface PodShare extends ContainerUsage, SegBounds {}

export interface WorkloadUsage {
  usage: ResourceUsage
  requests?: Resources
  limits?: Resources
  podCount: number // descendant Pods in the graph
  meteredPods: number // Pods with a reading; metrics-server lags behind new Pods
  // Sorted by name, so that the segments do not move on each update. Sums exactly to `usage`.
  pods: PodShare[]
  // By container name, over the metered Pods only, like `requests` and `limits`.
  containerBounds?: Record<string, SegBounds>
}

// Requests and limits also come only from Pods with a reading. Otherwise a rollout would look less
// loaded than it is. Returns null without any reading, so that the caller does not show "0 used".
export function aggregateWorkloadUsage(
  pods: KNode[],
  usage: Record<string, ResourceUsage> | undefined,
): WorkloadUsage | null {
  if (!usage || pods.length === 0) return null
  let cpuMilli = 0
  let memBytes = 0
  let metered = 0
  let reqCpu = 0
  let reqMem = 0
  let limCpu = 0
  let limMem = 0
  let hasReqCpu = false
  let hasReqMem = false
  let hasLimCpu = false
  let hasLimMem = false
  const byName = new Map<string, { cpuMilli: number; memBytes: number }>()
  const boundsByName = new Map<string, SegBounds>()
  const podShares: PodShare[] = []
  for (const p of pods) {
    const u = usage[p.id]
    if (!u) continue // from usage and bounds alike
    metered++
    cpuMilli += u.cpuMilli ?? 0
    memBytes += u.memBytes ?? 0
    podShares.push({
      name: p.name,
      cpuMilli: u.cpuMilli ?? 0,
      memBytes: u.memBytes ?? 0,
      reqCpu: p.requests?.cpuMilli,
      reqMem: p.requests?.memBytes,
      limCpu: p.limits?.cpuMilli,
      limMem: p.limits?.memBytes,
    })
    for (const c of u.containers ?? []) {
      const acc = byName.get(c.name) ?? { cpuMilli: 0, memBytes: 0 }
      acc.cpuMilli += c.cpuMilli ?? 0
      acc.memBytes += c.memBytes ?? 0
      byName.set(c.name, acc)
    }
    for (const cs of p.containerStatuses ?? []) {
      if (cs.init && !cs.sidecar) continue // The Pod's total does not include regular init containers.
      const acc = boundsByName.get(cs.name) ?? {}
      if (cs.cpuRequestMilli != null) acc.reqCpu = (acc.reqCpu ?? 0) + cs.cpuRequestMilli
      if (cs.memRequestBytes != null) acc.reqMem = (acc.reqMem ?? 0) + cs.memRequestBytes
      if (cs.cpuLimitMilli != null) acc.limCpu = (acc.limCpu ?? 0) + cs.cpuLimitMilli
      if (cs.memLimitBytes != null) acc.limMem = (acc.limMem ?? 0) + cs.memLimitBytes
      boundsByName.set(cs.name, acc)
    }
    if (p.requests?.cpuMilli != null) {
      hasReqCpu = true
      reqCpu += p.requests.cpuMilli
    }
    if (p.requests?.memBytes != null) {
      hasReqMem = true
      reqMem += p.requests.memBytes
    }
    if (p.limits?.cpuMilli != null) {
      hasLimCpu = true
      limCpu += p.limits.cpuMilli
    }
    if (p.limits?.memBytes != null) {
      hasLimMem = true
      limMem += p.limits.memBytes
    }
  }
  if (metered === 0) return null
  // Sorted, so that the segments do not move. A single container would only repeat the total.
  const containers: ContainerUsage[] = [...byName.entries()]
    .sort(([a], [b]) => a.localeCompare(b))
    .map(([name, v]) => ({ name, cpuMilli: v.cpuMilli, memBytes: v.memBytes }))
  return {
    usage: { cpuMilli, memBytes, containers: containers.length > 1 ? containers : undefined },
    requests: hasReqCpu || hasReqMem ? { cpuMilli: hasReqCpu ? reqCpu : undefined, memBytes: hasReqMem ? reqMem : undefined } : undefined,
    limits: hasLimCpu || hasLimMem ? { cpuMilli: hasLimCpu ? limCpu : undefined, memBytes: hasLimMem ? limMem : undefined } : undefined,
    podCount: pods.length,
    meteredPods: metered,
    pods: podShares.sort((a, b) => a.name.localeCompare(b.name)),
    containerBounds: boundsByName.size > 0 ? Object.fromEntries(boundsByName) : undefined,
  }
}
