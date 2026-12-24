import { describe, expect, it } from 'vitest'
import { aggregateWorkloadUsage } from './usageAggregate'
import type { KNode, ResourceUsage } from './types'

function pod(id: string, requests?: KNode['requests'], limits?: KNode['limits']): KNode {
  return { id, kind: 'Pod', name: id, namespace: 'ns', health: 'Healthy', requests, limits } as KNode
}

describe('aggregateWorkloadUsage', () => {
  it('sums usage and requests/limits across descendant pods', () => {
    const pods = [
      pod('a', { cpuMilli: 100, memBytes: 200 }, { cpuMilli: 250, memBytes: 500 }),
      pod('b', { cpuMilli: 100, memBytes: 200 }, { cpuMilli: 250, memBytes: 500 }),
    ]
    const usage: Record<string, ResourceUsage> = {
      a: { cpuMilli: 80, memBytes: 150 },
      b: { cpuMilli: 120, memBytes: 250 },
    }
    const agg = aggregateWorkloadUsage(pods, usage)
    expect(agg).toEqual({
      usage: { cpuMilli: 200, memBytes: 400 },
      requests: { cpuMilli: 200, memBytes: 400 },
      limits: { cpuMilli: 500, memBytes: 1000 },
      podCount: 2,
      meteredPods: 2,
      pods: [
        { name: 'a', cpuMilli: 80, memBytes: 150, reqCpu: 100, reqMem: 200, limCpu: 250, limMem: 500 },
        { name: 'b', cpuMilli: 120, memBytes: 250, reqCpu: 100, reqMem: 200, limCpu: 250, limMem: 500 },
      ],
    })
  })

  it('emits one share per metered pod only — an unmetered pod has no segment', () => {
    const agg = aggregateWorkloadUsage([pod('b'), pod('a')], { b: { cpuMilli: 70, memBytes: 10 } })
    expect(agg?.pods).toEqual([{ name: 'b', cpuMilli: 70, memBytes: 10 }])
  })

  it('sums usage AND its bound over only the metered pods, so the ratio is like-for-like', () => {
    // metrics-server has no reading for Pod b yet.
    const pods = [pod('a', { cpuMilli: 100 }), pod('b', { cpuMilli: 100 })]
    const agg = aggregateWorkloadUsage(pods, { a: { cpuMilli: 70 } })
    expect(agg?.usage).toEqual({ cpuMilli: 70, memBytes: 0 })
    expect(agg?.podCount).toBe(2)
    expect(agg?.meteredPods).toBe(1)
    expect(agg?.requests).toEqual({ cpuMilli: 100, memBytes: undefined })
  })

  it('sums per-container breakdowns by name across the fleet, name-sorted', () => {
    const pods = [pod('a'), pod('b')]
    const usage: Record<string, ResourceUsage> = {
      a: { cpuMilli: 120, memBytes: 300, containers: [{ name: 'sidecar', cpuMilli: 20, memBytes: 100 }, { name: 'app', cpuMilli: 100, memBytes: 200 }] },
      b: { cpuMilli: 130, memBytes: 320, containers: [{ name: 'app', cpuMilli: 105, memBytes: 210 }, { name: 'sidecar', cpuMilli: 25, memBytes: 110 }] },
    }
    const agg = aggregateWorkloadUsage(pods, usage)
    expect(agg?.usage.containers).toEqual([
      { name: 'app', cpuMilli: 205, memBytes: 410 },
      { name: 'sidecar', cpuMilli: 45, memBytes: 210 },
    ])
  })

  it('omits the breakdown when there is no real split (single-container pods carry none)', () => {
    const agg = aggregateWorkloadUsage([pod('a'), pod('b')], { a: { cpuMilli: 10 }, b: { cpuMilli: 20 } })
    expect(agg?.usage.containers).toBeUndefined()
  })

  it('sums app and native sidecar bounds across replicas while skipping regular init bounds', () => {
    // Regular init containers are not part of the Pod's total. An ephemeral container has no
    // bounds, so its entry is empty.
    const mk = (id: string): KNode =>
      ({
        id,
        kind: 'Pod',
        name: id,
        namespace: 'ns',
        health: 'Healthy',
        containerStatuses: [
          { name: 'app', ready: true, state: 'Running', cpuRequestMilli: 100, cpuLimitMilli: 500, memLimitBytes: 256 },
          { name: 'sidecar', init: true, sidecar: true, ready: true, state: 'Running', cpuRequestMilli: 50, memRequestBytes: 32, cpuLimitMilli: 100, memLimitBytes: 64 },
          { name: 'setup', init: true, ready: false, state: 'Terminated: Completed', cpuRequestMilli: 999 },
          { name: 'debugger', ephemeral: true, ready: false, state: 'Running' },
        ],
      }) as KNode
    const agg = aggregateWorkloadUsage([mk('a'), mk('b')], { a: { cpuMilli: 1 }, b: { cpuMilli: 1 } })
    expect(agg?.containerBounds).toEqual({
      app: { reqCpu: 200, limCpu: 1000, limMem: 512 },
      sidecar: { reqCpu: 100, reqMem: 64, limCpu: 200, limMem: 128 },
      debugger: {},
    })
  })

  it('returns null when no descendant pod has a usage reading', () => {
    expect(aggregateWorkloadUsage([pod('a', { cpuMilli: 100 })], {})).toBeNull()
    expect(aggregateWorkloadUsage([pod('a')], undefined)).toBeNull()
  })

  it('returns null for an empty pod set', () => {
    expect(aggregateWorkloadUsage([], { a: { cpuMilli: 10 } })).toBeNull()
  })

  it('leaves a bound undefined when no pod sets it', () => {
    const agg = aggregateWorkloadUsage([pod('a', { cpuMilli: 100, memBytes: 200 })], { a: { cpuMilli: 50, memBytes: 100 } })
    expect(agg?.requests).toEqual({ cpuMilli: 100, memBytes: 200 })
    expect(agg?.limits).toBeUndefined()
  })
})
