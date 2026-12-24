import { describe, expect, it } from 'vitest'
import { compareNamespaces, decideNamespacePick, mergeNamespaceHealth, mostTroubled, namespaceLabel, nextTroubled, troubledNamespaces } from './ns'
import { CLUSTER_SCOPE, type NamespaceInfo } from './api'
import type { LiveHealth } from './ns'

const list: NamespaceInfo[] = [
  { name: 'zeta', health: 'Healthy' },
  { name: 'alpha', health: 'Healthy' },
  { name: 'beta', health: 'Degraded', nonReady: 2 },
  { name: 'gamma', health: 'Degraded', nonReady: 5 },
  { name: 'delta', health: 'Progressing', nonReady: 1 },
]

describe('compareNamespaces', () => {
  it('orders by worst health, then non-ready count, then name', () => {
    const order = [...list].sort(compareNamespaces).map((n) => n.name)
    expect(order).toEqual(['gamma', 'beta', 'delta', 'alpha', 'zeta'])
  })
})

describe('mostTroubled', () => {
  it('returns the worst namespace', () => {
    expect(mostTroubled(list)?.name).toBe('gamma')
  })
  it('returns undefined for an empty list', () => {
    expect(mostTroubled([])).toBeUndefined()
  })
  it('skips the cluster pseudo-namespace even when it is the most degraded', () => {
    const withCluster: NamespaceInfo[] = [
      { name: CLUSTER_SCOPE, health: 'Degraded', nonReady: 99 },
      { name: 'alpha', health: 'Healthy' },
      { name: 'beta', health: 'Progressing', nonReady: 1 },
    ]
    expect(mostTroubled(withCluster)?.name).toBe('beta')
  })
})

describe('troubledNamespaces', () => {
  it('returns only Degraded/Progressing, worst-first (the badge-count set)', () => {
    const withNoise: NamespaceInfo[] = [
      ...list,
      { name: 'eps', health: 'Unknown', nonReady: 9 },
      { name: 'zid', health: 'Suspended' },
      { name: CLUSTER_SCOPE, health: 'Degraded', nonReady: 99 },
    ]
    expect(troubledNamespaces(withNoise).map((n) => n.name)).toEqual(['gamma', 'beta', 'delta'])
  })
})

describe('nextTroubled', () => {
  it('first step (current not troubled / unselected) lands on the worst', () => {
    expect(nextTroubled(list, null)?.name).toBe('gamma')
    expect(nextTroubled(list, 'alpha')?.name).toBe('gamma')
  })
  it('repeated steps advance worst→next-worst and wrap, so all troubled get visited', () => {
    expect(nextTroubled(list, 'gamma')?.name).toBe('beta')
    expect(nextTroubled(list, 'beta')?.name).toBe('delta')
    expect(nextTroubled(list, 'delta')?.name).toBe('gamma')
  })
  it('returns undefined when nothing is troubled', () => {
    expect(nextTroubled([{ name: 'a', health: 'Healthy' }], null)).toBeUndefined()
    expect(nextTroubled([], null)).toBeUndefined()
  })
})

describe('decideNamespacePick', () => {
  const withCluster: NamespaceInfo[] = [{ name: CLUSTER_SCOPE, health: 'Healthy' }, ...list]

  it('keeps the current selection when it is still in the list (no-op)', () => {
    expect(decideNamespacePick(list, 'gamma', 'ctxA', 'ctxA')).toBeNull()
  })

  it('keeps a same-named namespace carried across a context switch — continuity wins over switching', () => {
    expect(decideNamespacePick(withCluster, 'gamma', 'ctxB', 'ctxA')).toBeNull()
  })

  it('lands on the most troubled namespace WITHOUT a notice when the carried-over namespace is absent on a switch', () => {
    expect(decideNamespacePick(withCluster, 'ghost', 'ctxB', 'ctxA')).toEqual({ name: 'gamma', notify: false })
    expect(decideNamespacePick(list, 'ghost', 'ctxB', 'ctxA')).toEqual({ name: 'gamma', notify: false })
  })

  it('lands on the most troubled namespace WITH a notice for a stale ?ns= on first load (no prior context)', () => {
    // No resolved context means a first load, not a switch.
    expect(decideNamespacePick(withCluster, 'ghost', 'ctxA', null)).toEqual({ name: 'gamma', notify: true })
  })

  it('notifies for a namespace deleted in place (same context, not a switch)', () => {
    expect(decideNamespacePick(list, 'ghost', 'ctxA', 'ctxA')).toEqual({ name: 'gamma', notify: true })
  })
})

describe('mergeNamespaceHealth', () => {
  const poll: NamespaceInfo[] = [
    { name: 'api-b', health: 'Progressing', nonReady: 2 },
    { name: 'shop', health: 'Healthy' },
  ]
  const entry = (over: Partial<LiveHealth>): LiveHealth => ({ health: 'Healthy', gen: 5, ctx: 'ctxA', ...over })
  const apiB = (rows: NamespaceInfo[]) => rows.find((n) => n.name === 'api-b')!

  it('returns the poll list untouched when the live cache is empty', () => {
    expect(mergeNamespaceHealth(poll, {}, 5, 'ctxA')).toEqual(poll)
  })

  it('applies a current-context entry recorded in the current poll generation', () => {
    const merged = mergeNamespaceHealth(poll, { 'api-b': entry({ health: 'Healthy' }) }, 5, 'ctxA')
    expect(apiB(merged).health).toBe('Healthy')
    expect(apiB(merged).nonReady).toBeUndefined() // the count of the old list is dropped
    expect(merged.find((n) => n.name === 'shop')).toBe(poll[1])
  })

  it('keeps the live value until a newer poll supersedes it — the anti-flap invariant', () => {
    const cache = { 'api-b': entry({ health: 'Degraded', nonReady: 7, gen: 5 }) }
    expect(apiB(mergeNamespaceHealth(poll, cache, 5, 'ctxA')).health).toBe('Degraded')
    expect(apiB(mergeNamespaceHealth(poll, cache, 6, 'ctxA')).health).toBe('Progressing')
  })

  it('ignores an entry recorded under a different context (same namespace name across clusters)', () => {
    const merged = mergeNamespaceHealth(poll, { 'api-b': entry({ health: 'Healthy', ctx: 'ctxB' }) }, 5, 'ctxA')
    expect(apiB(merged).health).toBe('Progressing')
  })

  it('ignores a cached entry for a namespace absent from the poll list', () => {
    expect(mergeNamespaceHealth(poll, { ghost: entry({ health: 'Degraded' }) }, 5, 'ctxA')).toEqual(poll)
  })
})

describe('namespaceLabel', () => {
  it('maps the cluster sentinel to the user-facing [cluster] label, never the raw __cluster__', () => {
    expect(namespaceLabel(CLUSTER_SCOPE)).toBe('[cluster]')
    expect(namespaceLabel(CLUSTER_SCOPE)).not.toContain('__')
  })
  it('passes a real namespace name through unchanged', () => {
    expect(namespaceLabel('team-a')).toBe('team-a')
  })
})
