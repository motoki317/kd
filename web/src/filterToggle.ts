// A second solo clears the last chip: an empty filter is a valid selection, not a reset to
// defaults.
export function toggleInSet<T>(current: ReadonlySet<T>, item: T, solo: boolean): Set<T> {
  if (solo) {
    if (current.size === 1 && current.has(item)) return new Set<T>()
    return new Set<T>([item])
  }
  const next = new Set(current)
  next.has(item) ? next.delete(item) : next.add(item)
  return next
}
