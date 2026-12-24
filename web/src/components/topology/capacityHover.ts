import { createMemo, createSignal } from 'solid-js'
import { type CapTipData } from '../../capacityTooltips'
import type { Health, KNode } from '../../types'

export function createCapacityHover(src: {
  capacityNodes: () => KNode[]
  nodeFaded: (n: { id: string; health: string; kind: string }) => boolean
  selectedId: () => string | null
  matches: () => Set<string> | null
  healthFilter: () => Health | null | undefined
}) {
  // Not an SVG <title>, because the browser shows that only after about 700 ms.
  const [capTip, setCapTip] = createSignal<{ d: CapTipData; x: number; y: number } | null>(null)
  const showTip = (d: CapTipData, e: PointerEvent) => setCapTip({ d, x: e.clientX, y: e.clientY })

  // A Pod id, or `small:<host>`, `other:<host>` or `overhead:<host>` for a block that is not one Pod.
  const [capHover, setCapHover] = createSignal<string | null>(null)
  const capHoverHost = createMemo<string | null>(() => {
    const h = capHover()
    if (!h) return null
    const colon = h.indexOf(':')
    if (colon >= 0) return h.slice(colon + 1)
    for (const n of src.capacityNodes()) if (n.id === h) return n.host ?? null
    return null
  })
  const capRowFaded = (host: string) => {
    const hh = capHoverHost()
    return hh !== null && hh !== host
  }
  const capSegFaded = (n: { id: string; health: string; kind: string; host?: string }) => {
    const h = capHover()
    // capRowFaded already dims the other rows. Fading their segments too makes them almost invisible.
    if (h) return capRowFaded(n.host ?? '') ? false : n.id !== h
    return src.nodeFaded(n)
  }
  // The block is never the selected Pod, so it fades whenever something else is in focus.
  const capAggFaded = (marker: string) => {
    const h = capHover()
    if (h) return capRowFaded(marker.slice(marker.indexOf(':') + 1)) ? false : marker !== h
    return !!src.selectedId() || !!src.matches() || !!src.healthFilter()
  }

  return { capTip, setCapTip, showTip, setCapHover, capRowFaded, capSegFaded, capAggFaded }
}
