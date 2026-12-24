// Returns null for a key that it does not handle, so that the caller leaves the event alone.
// Accepts both arrow directions for horizontal and vertical widgets.
export function nextRovingIndex(key: string, current: number, length: number): number | null {
  if (length <= 0 || current < 0) return null
  switch (key) {
    case 'ArrowRight':
    case 'ArrowDown':
      return (current + 1) % length
    case 'ArrowLeft':
    case 'ArrowUp':
      return (current - 1 + length) % length
    case 'Home':
      return 0
    case 'End':
      return length - 1
    default:
      return null
  }
}
