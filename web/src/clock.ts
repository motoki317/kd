// One clock for the whole app, so that the canvas and the drawer show the same age. A tick each
// second is cheap: an age above one minute gives the same string, so the DOM does not change.
import { createSignal } from 'solid-js'

const [now, setNow] = createSignal(new Date())
let timer: ReturnType<typeof setInterval> | undefined

// Started on the first read, so that an import opens no timer in tests. Never stopped, because all
// views share it.
function ensureTicking() {
  if (timer) return
  timer = setInterval(() => setNow(new Date()), 1_000)
}

export function useNow(): Date {
  ensureTicking()
  return now()
}
