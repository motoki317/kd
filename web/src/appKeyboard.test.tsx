import { cleanup, fireEvent, render } from '@solidjs/testing-library'
import { createSignal } from 'solid-js'
import { afterEach, describe, expect, it } from 'vitest'
import { createAppKeyboard } from './appKeyboard'
import type { Health, KNode } from './types'

afterEach(cleanup)

const nodes: KNode[] = [
  { id: 'a', kind: 'Pod', name: 'web-a', health: 'Healthy' },
  { id: 'b', kind: 'Pod', name: 'web-b', health: 'Healthy' },
]

function mount() {
  const [selectedId, setSelectedId] = createSignal<string | null>('a')
  const [search, setSearch] = createSignal('')
  const [healthFilter, setHealthFilter] = createSignal<Health | null>(null)
  const [kindFilter, setKindFilter] = createSignal(new Set<string>())
  const [showHelp, setShowHelp] = createSignal(false)
  const view = render(() => {
    createAppKeyboard({
      nodes: () => nodes,
      search, setSearch, healthFilter, setHealthFilter, kindFilter, setKindFilter, selectedId, setSelectedId, showHelp, setShowHelp,
    })
    return (
      <>
        <select data-testid="select" />
        <pre tabindex="0"><button data-testid="in-body" /></pre>
        <svg tabindex="0" data-testid="canvas"><g tabindex="0" data-testid="card" /></svg>
      </>
    )
  })
  return { selectedId, ...view }
}

describe('arrow keys', () => {
  it.each(['canvas', 'card', 'body'])('step the selection from the %s', (from) => {
    const { selectedId, getByTestId } = mount()
    const notPrevented = fireEvent.keyDown(from === 'body' ? document.body : getByTestId(from), { key: 'ArrowDown' })
    expect(selectedId()).toBe('b')
    expect(notPrevented).toBe(false)
  })

  it.each(['select', 'in-body'])('stay with the browser inside a control or text body that uses them (%s)', (from) => {
    const { selectedId, getByTestId } = mount()
    const notPrevented = fireEvent.keyDown(getByTestId(from), { key: 'ArrowDown' })
    expect(selectedId()).toBe('a')
    expect(notPrevented).toBe(true)
  })
})
