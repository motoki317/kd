import { describe, expect, it } from 'vitest'
import { createRoot, createSignal, flush } from 'solid-js'
import { createLiveHealth } from './liveHealth'
import type { NamespaceInfo } from './api'

const basePoll: NamespaceInfo[] = [
  { name: 'api-b', health: 'Progressing', nonReady: 2 },
  { name: 'shop', health: 'Healthy' },
]
const apiB = (rows: NamespaceInfo[]) => rows.find((n) => n.name === 'api-b')!

// Drive the factory with plain signals standing in for the cluster-session inputs, so the cache's
// context/generation gating is exercised synchronously without mocking the /namespaces resource.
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
      // Navigating elsewhere swaps the list object but does NOT bump the poll generation:
      h.setNamespaceList([...basePoll])
      flush()
      expect(apiB(h.mergedNamespaces()).health).toBe('Degraded') // no flap when leaving the namespace
      h.setPollGen(1) // a genuine /namespaces stream push lands
      flush()
      expect(apiB(h.mergedNamespaces()).health).toBe('Progressing') // self-corrects to the stream value
    }))

  it('drops a late summary whose stream context is no longer current', () =>
    harness((h) => {
      h.setCtx('ctxB')
      flush()
      h.recordSummary('ctxA', 'api-b', { health: 'Healthy' }) // queued event from the torn-down ctxA stream
      flush()
      h.setCtx('ctxA')
      flush()
      expect(apiB(h.mergedNamespaces()).health).toBe('Progressing') // never recorded
    }))

  it("does not bleed one context's cached health into a same-named namespace of another", () =>
    harness((h) => {
      h.recordSummary('ctxA', 'api-b', { health: 'Healthy' })
      flush()
      h.setCtx('ctxB') // ctxB also has an 'api-b'
      flush()
      expect(apiB(h.mergedNamespaces()).health).toBe('Progressing') // ctxA's entry must not apply here
    }))
})
