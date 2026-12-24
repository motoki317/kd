// Only four bindings on purpose: docs/design.md, "Controls". To add one, remove one.

import { onSettled, type Accessor, type Setter } from 'solid-js'
import { navCandidates, nextSelection } from './nav'
import type { Health, KNode } from './types'

// A select changes its value with the arrows, and a focused log or manifest body (<pre>) scrolls.
// Tabs and toolbars handle the arrows themselves and prevent the default.
const ownsArrows = (el: HTMLElement | null) => !!el?.closest?.('select, pre')

export function createAppKeyboard(deps: {
  nodes: Accessor<KNode[]>
  search: Accessor<string>
  setSearch: Setter<string>
  healthFilter: Accessor<Health | null>
  setHealthFilter: Setter<Health | null>
  kindFilter: Accessor<Set<string>>
  setKindFilter: Setter<Set<string>>
  selectedId: Accessor<string | null>
  setSelectedId: Setter<string | null>
  showHelp: Accessor<boolean>
  setShowHelp: Setter<boolean>
}) {
  const {
    nodes,
    search,
    setSearch,
    healthFilter,
    setHealthFilter,
    kindFilter,
    setKindFilter,
    selectedId,
    setSelectedId,
    showHelp,
    setShowHelp,
  } = deps

  let searchEl: HTMLInputElement | undefined
  onSettled(() => {
    const onKey = (e: KeyboardEvent) => {
      const el = e.target as HTMLElement | null
      const typing = el?.tagName === 'INPUT' || el?.tagName === 'TEXTAREA'
      if (e.metaKey || e.ctrlKey || e.altKey) return
      if (e.key === '?' && !typing) {
        setShowHelp((s) => !s)
      } else if (e.key === '/' && !typing) {
        e.preventDefault()
        searchEl?.focus()
        searchEl?.select()
      } else if (!typing && !e.defaultPrevented && !ownsArrows(el) && (e.key === 'ArrowDown' || e.key === 'ArrowUp')) {
        e.preventDefault()
        const cand = navCandidates(nodes(), search(), healthFilter(), kindFilter())
        setSelectedId((cur) => nextSelection(cand, cur, e.key === 'ArrowDown' ? 1 : -1) ?? cur)
      } else if (e.key === 'Escape') {
        if (showHelp()) setShowHelp(false)
        else if (typing) (el as HTMLElement).blur()
        else if (selectedId()) setSelectedId(null)
        else if (search() || healthFilter() || kindFilter().size > 0) {
          setSearch('')
          setHealthFilter(null)
          setKindFilter(new Set<string>())
        }
      }
    }
    window.addEventListener('keydown', onKey)
    return () => window.removeEventListener('keydown', onKey)
  })

  return {
    searchRef: (el: HTMLInputElement) => (searchEl = el),
  }
}
