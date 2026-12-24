import { render as mount } from '@solidjs/web'
import { configure, getQueriesForElement } from '@testing-library/dom'
import { flush } from 'solid-js'

export { fireEvent, screen, waitFor, within } from '@testing-library/dom'

// A signal write shows up on the next microtask. A user event ends its task before the next one, so
// an event fired in a test commits its writes before the test reads the DOM.
configure({
  eventWrapper: (fire) => {
    const result = fire()
    flush()
    return result
  },
})

const mounted = new Set<() => void>()

export function render(ui: Parameters<typeof mount>[0]) {
  const container = document.body.appendChild(document.createElement('div'))
  const dispose = mount(ui, container)
  flush()
  const unmount = () => {
    mounted.delete(unmount)
    dispose()
    container.remove()
  }
  mounted.add(unmount)
  return { container, unmount, ...getQueriesForElement(document.body) }
}

export function cleanup() {
  for (const unmount of mounted) unmount()
}
