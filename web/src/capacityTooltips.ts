import { formatQuantity, type CapAggregate, type CapRow, type CapSeg } from './capacityLayout'
import type { CapResource } from './resource'

// The view adds `hint`, because it depends on whether the row is expanded.
export type CapTipData = { title: string; sub?: string; value: string; hint?: string }

// One number only, because the bar already prints "use / cap" and "req / cap". Near-limit comes
// before bursting because it is more urgent: CPU throttles, and memory gets OOM-killed.
export const tipFromSeg = (s: CapSeg, metric: 'use' | 'req', resource: CapResource): CapTipData => ({
  title: s.node.name,
  sub:
    metric === 'use' && s.nearLimit
      ? resource === 'cpu'
        ? 'near its CPU limit — throttling'
        : 'near its memory limit — OOM risk'
      : metric === 'use' && s.over
        ? 'using more than it requested'
        : undefined,
  value: formatQuantity(metric === 'use' ? s.use : s.req ?? 0, resource),
})

export const tipFromAgg = (a: CapAggregate, metric: 'use' | 'req', resource: CapResource): CapTipData => ({
  title: a.variant === 'small' ? `${a.count} small pod${a.count === 1 ? '' : 's'}` : 'Other namespaces',
  sub: a.variant === 'other' ? `${a.count} pod${a.count === 1 ? '' : 's'} outside this namespace` : undefined,
  value: formatQuantity(metric === 'use' ? a.use : a.req, resource),
})

// The rest after subtracting every Pod: kubelet, container runtime, and system daemons. Other
// namespaces are not part of it.
export const tipFromNodeUse = (row: CapRow, resource: CapResource): CapTipData => ({
  title: 'Overhead',
  sub: 'non-pod / system (kubelet, runtime)',
  value: formatQuantity(Math.max(0, (row.nodeUse ?? 0) - row.useTotal), resource),
})
