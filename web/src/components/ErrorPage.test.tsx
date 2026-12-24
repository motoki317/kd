import { createEffect, createMemo, createSignal } from 'solid-js'
import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import { cleanup, fireEvent, render } from '../testing'
import ErrorPage from './ErrorPage'

beforeEach(() => void vi.spyOn(console, 'error').mockImplementation(() => {}))
afterEach(() => {
  cleanup()
  vi.restoreAllMocks()
})

const fail = (broken: boolean) => {
  if (broken) throw new Error('boom')
  return 'live'
}
const parts = {
  memo: (broken: () => boolean) => {
    const status = createMemo(() => fail(broken()))
    return <span>{status()}</span>
  },
  effect: (broken: () => boolean) => {
    createEffect(broken, (b) => void fail(b))
    return <span>live</span>
  },
}

it.each(['memo', 'effect'] as const)('replaces the page when a %s throws', (kind) => {
  const [broken, setBroken] = createSignal(false)
  const Part = () => parts[kind](broken)
  const { getByRole, getByText, queryByText } = render(() => (
    <ErrorPage>
      <button onClick={() => setBroken(true)}>break</button>
      <Part />
    </ErrorPage>
  ))
  expect(queryByText('live')).not.toBeNull()

  fireEvent.click(getByText('break'))
  expect(queryByText('live')).toBeNull()
  expect(getByRole('button', { name: 'Reload' })).toBeTruthy()
  expect(console.error).toHaveBeenCalledWith(expect.objectContaining({ message: 'boom' }))
})
