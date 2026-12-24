import { afterEach, expect, it, vi } from 'vitest'
import App from './App'
import { cleanup, fireEvent, render, waitFor } from './testing'

vi.mock('./components/DetailDrawer', () => {
  throw new Error('chunk is gone')
})
vi.mock('./api', async (importOriginal) => ({
  ...(await importOriginal<typeof import('./api')>()),
  fetchContexts: async () => ({ enabled: false, default: 'test', contexts: [] }),
  fetchKinds: async () => ({}),
  streamNamespaces: () => () => {},
}))

afterEach(() => {
  cleanup()
  vi.restoreAllMocks()
})

it('keeps the rest of the UI working when the drawer chunk cannot load', async () => {
  const logged = vi.spyOn(console, 'error').mockImplementation(() => {})
  const { getByLabelText, queryByRole } = render(() => <App />)
  await waitFor(() => expect(logged).toHaveBeenCalled())

  fireEvent.click(getByLabelText('Show keyboard shortcuts'))
  expect(queryByRole('dialog', { name: 'Help' })).not.toBeNull()
})
