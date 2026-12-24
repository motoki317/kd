// Bars of the drawer: docs/frontend-internals.md, "Drawer resource gauges".
import type { KNode, Resources, ResourceUsage } from './types'
import { resourceOf, type CapResource } from './resource'

const RES: CapResource[] = ['cpu', 'memory']
const LABEL: Record<CapResource, string> = { cpu: 'CPU', memory: 'Mem' }

interface ResBarModel {
  key: string // 'lim' | 'req' | 'cap' | 'alloc' | 'node'
  label: string
  ceil?: number // undefined when unconstrained
  usage?: number // undefined without metrics
  // Fractions of the longest bar in the group, so that equal usage has equal length on each bar.
  fillFrac: number
  boundFrac?: number
  over: boolean
  unconstrained?: boolean // no limit, request, or host capacity
}

export interface ResGroupModel {
  res: CapResource
  label: string
  unitRef: number // formatPair takes the unit from this, so that the bars of a group share one
  bars: ResBarModel[]
}

export interface ResBarInputs {
  isNode: boolean
  usage?: ResourceUsage
  capacity?: Resources // physical, for "Cap"
  allocatable?: Resources // schedulable, for "Alloc"
  // Pod or workload, own or summed:
  request?: Resources
  limit?: Resources
  hostCapacity?: Resources // fallback for an unconstrained Pod
}

interface Bound {
  key: string
  label: string
  val: number
}

function scaleBars(bounds: Bound[], use: number | undefined): ResBarModel[] {
  const groupMax = Math.max(use ?? 0, ...bounds.map((b) => b.val))
  const scale = groupMax > 0 ? 1 / groupMax : 0
  return bounds.map((b) => ({
    key: b.key,
    label: b.label,
    ceil: b.val,
    usage: use,
    fillFrac: use != null ? use * scale : 0,
    boundFrac: b.val * scale,
    over: use != null && use > b.val,
  }))
}

export function drawerResourceBars(input: ResBarInputs): ResGroupModel[] {
  const groups: ResGroupModel[] = []
  for (const res of RES) {
    const use = resourceOf(input.usage, res)
    let bounds: Bound[]
    if (input.isNode) {
      const cap = resourceOf(input.capacity, res)
      const alloc = resourceOf(input.allocatable, res)
      bounds = [
        cap != null && cap > 0 ? { key: 'cap', label: 'Cap', val: cap } : null,
        alloc != null && alloc > 0 ? { key: 'alloc', label: 'Alloc', val: alloc } : null,
      ].filter((b): b is Bound => b !== null)
    } else {
      const lim = resourceOf(input.limit, res)
      const req = resourceOf(input.request, res)
      const hostCap = resourceOf(input.hostCapacity, res)
      bounds = [
        lim != null && lim > 0 ? { key: 'lim', label: 'Lim', val: lim } : null,
        req != null && req > 0 ? { key: 'req', label: 'Req', val: req } : null,
      ].filter((b): b is Bound => b !== null)
      if (bounds.length === 0 && hostCap != null && hostCap > 0) bounds = [{ key: 'node', label: 'Node', val: hostCap }]
    }
    if (bounds.length > 0) {
      const unitRef = Math.max(...bounds.map((b) => b.val))
      groups.push({ res, label: LABEL[res], unitRef, bars: scaleBars(bounds, use) })
      continue
    }
    // Usage without a bound gets a dashed track, so that it does not look full.
    if (use != null) {
      groups.push({
        res,
        label: LABEL[res],
        unitRef: use || 1,
        bars: [{ key: 'none', label: 'Use', usage: use, fillFrac: 0, over: false, unconstrained: true }],
      })
    }
  }
  return groups
}

// The scale for a Pod that sets no request or limit.
export function hostNodeCapacity(hostName: string | undefined, capacityNodes: KNode[]): Resources | undefined {
  if (!hostName) return undefined
  const node = capacityNodes.find((n) => n.kind === 'Node' && n.name === hostName)
  return node?.capacityRes ?? node?.allocatable
}
