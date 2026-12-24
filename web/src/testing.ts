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

export class FakeWebSocket {
  static readonly OPEN = 1
  static all: FakeWebSocket[] = []
  static get last() {
    return FakeWebSocket.all[FakeWebSocket.all.length - 1]
  }
  readyState = FakeWebSocket.OPEN
  // Like a real socket, a closed one can still deliver queued events.
  closed = false
  onopen: (() => void) | null = null
  onmessage: ((e: { data: string }) => void) | null = null
  onclose: (() => void) | null = null
  readonly url: URL
  constructor(url: URL) {
    this.url = url
    FakeWebSocket.all.push(this)
  }
  close() {
    this.closed = true
  }
  open() {
    this.onopen?.()
    flush()
  }
  deliver(event: string, data: unknown = {}) {
    this.onmessage?.({ data: JSON.stringify({ event, data }) })
    flush()
  }
  drop() {
    this.readyState = 3
    this.onclose?.()
    flush()
  }
}
