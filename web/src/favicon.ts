// The favicon shows the worst health in the cluster, so that a user with one tab per cluster sees
// trouble without opening each tab.

import { HEALTH_ORDER, worstNonHealthy } from './health'
import type { Health } from './types'

// Based on --health-* in styles/tokens.css, because an SVG in a data URL cannot read CSS variables.
const HEALTH_HEX: Record<Health, string> = {
  Healthy: '#18be94',
  Progressing: '#2f86eb',
  Degraded: '#e5544b',
  Suspended: '#f0a92a',
  Unknown: '#9aa5b1',
}

export function worstHealth(counts: Partial<Record<Health, number>>): Health | null {
  return worstNonHealthy(HEALTH_ORDER.filter((h) => counts[h]))
}

// The white outline keeps the badge visible on light and dark browser tabs.
export function faviconSvg(worst: Health | null): string {
  const badge = worst
    ? `<circle cx="12.5" cy="12.5" r="3.2" fill="${HEALTH_HEX[worst]}" stroke="#ffffff" stroke-width="0.9"/>`
    : ''
  return (
    '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 16 16" width="32" height="32">' +
    '<rect x="5" y="2" width="6" height="2.4" rx="1" fill="#2f6feb"/>' +
    '<rect x="3" y="6.6" width="10" height="2.4" rx="1" fill="#2f6feb"/>' +
    '<rect x="1" y="11.2" width="14" height="2.4" rx="1" fill="#2f6feb"/>' +
    badge +
    '</svg>'
  )
}

export function faviconDataUrl(worst: Health | null): string {
  return `data:image/svg+xml,${encodeURIComponent(faviconSvg(worst))}`
}
