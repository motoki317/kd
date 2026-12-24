import { describe, it, expect } from 'vitest'
import { drawerResourceBars, hostNodeCapacity } from './resourceBars'
import type { KNode } from './types'

const Gi = 1024 ** 3

describe('drawerResourceBars — Pod / workload', () => {
  it('puts both bars on ONE shared scale: same usage ⇒ same fill, bounds differ only in track length', () => {
    const g = drawerResourceBars({
      isNode: false,
      usage: { cpuMilli: 300, memBytes: 1 * Gi },
      request: { cpuMilli: 200, memBytes: 1 * Gi },
      limit: { cpuMilli: 400, memBytes: 2 * Gi },
    })
    const cpu = g.find((x) => x.res === 'cpu')!
    expect(cpu.bars.map((b) => b.label)).toEqual(['Lim', 'Req'])
    const [lim, req] = cpu.bars
    expect(lim.ceil).toBe(400)
    expect(req.ceil).toBe(200)
    // The longest bar is the limit of 400, so usage 300 fills 0.75 on both.
    expect(lim.fillFrac).toBeCloseTo(0.75)
    expect(req.fillFrac).toBeCloseTo(0.75)
    expect(lim.boundFrac).toBeCloseTo(1.0)
    expect(req.boundFrac).toBeCloseTo(0.5)
    expect(lim.over).toBe(false)
    expect(req.over).toBe(true)
  })

  it('lets the fill run to the full scale when usage bursts past every bound', () => {
    const g = drawerResourceBars({ isNode: false, usage: { cpuMilli: 500 }, request: { cpuMilli: 200 } })
    const req = g[0].bars[0]
    expect(req.fillFrac).toBeCloseTo(1.0)
    expect(req.boundFrac).toBeCloseTo(0.4)
    expect(req.over).toBe(true)
  })

  it('reads exactly at the bound as a full bar, not over', () => {
    const g = drawerResourceBars({ isNode: false, usage: { cpuMilli: 200 }, limit: { cpuMilli: 200 } })
    const lim = g[0].bars[0]
    expect(lim.fillFrac).toBeCloseTo(1.0)
    expect(lim.boundFrac).toBeCloseTo(1.0)
    expect(lim.over).toBe(false)
  })

  it('falls back to the HOST NODE capacity as the bound when neither limit nor request is set', () => {
    const g = drawerResourceBars({ isNode: false, usage: { cpuMilli: 250 }, hostCapacity: { cpuMilli: 4000 } })
    const bar = g[0].bars[0]
    expect(bar.label).toBe('Node')
    expect(bar.ceil).toBe(4000)
    expect(bar.fillFrac).toBeCloseTo(0.0625)
    expect(bar.boundFrac).toBeCloseTo(1.0)
    expect(bar.unconstrained).toBeFalsy()
  })

  it('marks a truly unconstrained resource (no bound, no host capacity) so the track shows dashed', () => {
    const g = drawerResourceBars({ isNode: false, usage: { cpuMilli: 250 } })
    expect(g[0].bars[0].unconstrained).toBe(true)
    expect(g[0].bars[0].usage).toBe(250)
    expect(g[0].bars[0].boundFrac).toBeUndefined()
  })

  it('still shows the bars (empty fill, bound-length tracks) from spec bounds when metrics are unavailable', () => {
    const g = drawerResourceBars({ isNode: false, request: { cpuMilli: 200 }, limit: { cpuMilli: 400 } })
    const cpu = g[0]
    expect(cpu.bars.map((b) => b.label)).toEqual(['Lim', 'Req'])
    expect(cpu.bars.every((b) => b.usage === undefined && b.fillFrac === 0)).toBe(true)
    expect(cpu.bars[0].boundFrac).toBeCloseTo(1.0)
    expect(cpu.bars[1].boundFrac).toBeCloseTo(0.5)
  })

  it('omits a resource entirely when it has neither usage nor any bound', () => {
    const g = drawerResourceBars({ isNode: false, usage: { cpuMilli: 100 } })
    expect(g.map((x) => x.res)).toEqual(['cpu'])
  })
})

describe('drawerResourceBars — Node', () => {
  it('builds a Cap bar (bound=capacity) over an Alloc bar (bound=allocatable), one shared scale', () => {
    const g = drawerResourceBars({
      isNode: true,
      usage: { cpuMilli: 600, memBytes: 2 * Gi },
      capacity: { cpuMilli: 4000, memBytes: 8 * Gi },
      allocatable: { cpuMilli: 3800, memBytes: 7 * Gi },
    })
    const cpu = g.find((x) => x.res === 'cpu')!
    expect(cpu.bars.map((b) => b.label)).toEqual(['Cap', 'Alloc'])
    expect(cpu.bars[0].ceil).toBe(4000)
    expect(cpu.bars[1].ceil).toBe(3800)
    expect(cpu.bars.every((b) => b.usage === 600)).toBe(true)
    expect(cpu.bars[0].fillFrac).toBeCloseTo(cpu.bars[1].fillFrac)
    expect(cpu.bars[1].boundFrac).toBeCloseTo(0.95)
  })

  it('flags only the Alloc bar over when node usage spills past allocatable into reserved', () => {
    const g = drawerResourceBars({
      isNode: true,
      usage: { cpuMilli: 3900 }, // between allocatable and capacity
      capacity: { cpuMilli: 4000 },
      allocatable: { cpuMilli: 3800 },
    })
    const [cap, alloc] = g[0].bars
    expect(cap.over).toBe(false)
    expect(alloc.over).toBe(true)
    expect(alloc.fillFrac).toBeCloseTo(0.975)
    expect(alloc.boundFrac).toBeCloseTo(0.95)
  })
})

describe('hostNodeCapacity', () => {
  const feed: KNode[] = [
    { id: 'n', kind: 'Node', name: 'host-1', health: 'Healthy', capacityRes: { cpuMilli: 4000 }, allocatable: { cpuMilli: 3800 } },
    { id: 'n2', kind: 'Node', name: 'host-2', health: 'Healthy', allocatable: { cpuMilli: 2000 } },
  ]

  it('returns the host node total capacity (preferring capacityRes)', () => {
    expect(hostNodeCapacity('host-1', feed)).toEqual({ cpuMilli: 4000 })
  })
  it('falls back to allocatable when capacityRes is absent', () => {
    expect(hostNodeCapacity('host-2', feed)).toEqual({ cpuMilli: 2000 })
  })
  it('returns undefined for an unknown or absent host', () => {
    expect(hostNodeCapacity('ghost', feed)).toBeUndefined()
    expect(hostNodeCapacity(undefined, feed)).toBeUndefined()
  })
})
