export type CapResource = 'cpu' | 'memory'

export const resourceOf = (r: { cpuMilli?: number; memBytes?: number } | undefined, res: CapResource): number | undefined =>
  !r ? undefined : res === 'cpu' ? r.cpuMilli : r.memBytes
