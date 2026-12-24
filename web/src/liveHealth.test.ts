import { describe, expect, it } from 'vitest'
import { createRoot, createSignal, flush } from 'solid-js'
import { createLiveHealth } from './liveHealth'
import type { NamespaceInfo } from './api'

const basePoll: NamespaceInfo[] = [
  { name: 'api-b', health: 'Progressing', nonReady: 2 },
  { name: 'shop', health: 'Healthy' },
]
const apiB = (rows: NamespaceInfo[]) => rows.find((n) => n.name === 'api-b')!

function harness<T>(run: (h: ReturnType<typeof build>) => T): T {
  const { h, dispose } = createRoot((dispose) => ({ h: build(), dispose }))
  try {
    return run(h)
  } finally {
    dispose()
  }
}
function build() {
  const [ctx, setCtx] = createSignal<string | null>('ctxA')
  const [pollGen, setPollGen] = createSignal(0)
  const [namespaceList, setNamespaceList] = createSignal<NamespaceInfo[]>(basePoll)
  const { mergedNamespaces, recordSummary } = createLiveHealth({ ctx, namespaceList, pollGen })
  return { ctx, setCtx, pollGen, setPollGen, namespaceList, setNamespaceList, mergedNamespaces, recordSummary }
}

describe('createLiveHealth', () => {
  it('overlays a recorded summary onto the matching namespace', () =>
    harness((h) => {
      h.recordSummary('ctxA', 'api-b', { health: 'Healthy' })
      flush()
      expect(apiB(h.mergedNamespaces()).health).toBe('Healthy')
      expect(apiB(h.mergedNamespaces()).nonReady).toBeUndefined()
    }))

  it('holds the live value across an unrelated list change, then yields to a newer poll', () =>
    harness((h) => {
      h.recordSummary('ctxA', 'api-b', { health: 'Degraded', nonReady: 7 })
      flush()
      // Navigation replaces the list object without a new push.
      h.setNamespaceList([...basePoll])
      flush()
      expect(apiB(h.mergedNamespaces()).health).toBe('Degraded')
      h.setPollGen(1) // a new list arrives
      flush()
      expect(apiB(h.mergedNamespaces()).health).toBe('Progressing')
    }))

  it('drops a late summary whose stream context is no longer current', () =>
    harness((h) => {
      h.setCtx('ctxB')
      flush()
      h.recordSummary('ctxA', 'api-b', { health: 'Healthy' }) // an event that was still queued when the ctxA stream closed
      flush()
      h.setCtx('ctxA')
      flush()
      expect(apiB(h.mergedNamespaces()).health).toBe('Progressing')
    }))

  it("does not bleed one context's cached health into a same-named namespace of another", () =>
    harness((h) => {
      h.recordSummary('ctxA', 'api-b', { health: 'Healthy' })
      flush()
      h.setCtx('ctxB')
      flush()
      expect(apiB(h.mergedNamespaces()).health).toBe('Progressing')
    }))
})
