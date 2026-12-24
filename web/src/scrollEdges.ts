// Shows a fade where a scrollable row continues, so that a cut-off row does not look complete.
export interface ScrollEdges {
  l: boolean // content hidden on the left
  r: boolean // content hidden on the right
}

// scrollLeft can be fractional, so a row at its end could still show a fade.
const EPS = 1

export function scrollEdges(scrollLeft: number, scrollWidth: number, clientWidth: number): ScrollEdges {
  const overflow = scrollWidth - clientWidth
  if (overflow <= EPS) return { l: false, r: false }
  return { l: scrollLeft > EPS, r: scrollLeft < overflow - EPS }
}
