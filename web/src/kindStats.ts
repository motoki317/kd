import { worstNonHealthy } from './health'
import type { PositionedNode } from './layout'
import type { Health } from './types'

export interface KindStat {
  count: number
  // null when all are Healthy
  worst: Health | null
}

// Counts the resources behind a collapsed pill, because they are not in `nodes`. When the pill is
// expanded they are, so it adds nothing. A fold can also hide children of another kind, such as a
// Workflow's Pods.
export function kindStats(nodes: PositionedNode[]): Map<string, KindStat> {
  const stats = new Map<string, KindStat>()
  const add = (n: { kind: string; health: Health }) => {
    const s = stats.get(n.kind)
    if (!s) {
      stats.set(n.kind, { count: 1, worst: worstNonHealthy([n.health]) })
      return
    }
    s.count++
    s.worst = worstNonHealthy(s.worst ? [s.worst, n.health] : [n.health])
  }
  for (const n of nodes) {
    if (n.collapse) {
      if (!n.collapse.expanded) {
        for (const h of n.collapse.hidden) add(h)
        for (const h of n.collapse.hiddenDescendants ?? []) add(h)
      }
      continue
    }
    add(n)
  }
  return stats
}
