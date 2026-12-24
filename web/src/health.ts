import type { Health } from './types'

export const HEALTH_ORDER: Health[] = ['Healthy', 'Progressing', 'Degraded', 'Suspended', 'Unknown']

// Must match graph.severity on the server.
export const healthSeverity: Record<Health, number> = {
  Degraded: 4,
  Progressing: 3,
  Unknown: 2,
  Suspended: 1,
  Healthy: 0,
}

export function worstNonHealthy(healths: Iterable<Health>): Health | null {
  let worst: Health | null = null
  for (const h of healths) {
    if (h === 'Healthy') continue
    if (worst === null || healthSeverity[h] > healthSeverity[worst]) worst = h
  }
  return worst
}

// A beginner does not know what "Unknown" means, so tooltips show these texts.
export const healthHint: Record<Health, string> = {
  Healthy: 'Healthy — all resources are OK',
  Progressing: 'Progressing — a change is rolling out',
  Degraded: 'Degraded — something is broken',
  Suspended: 'Suspended — intentionally paused',
  Unknown: "Unknown — kd can't classify these (often custom resources)",
}

export function healthColor(h: Health): string {
  switch (h) {
    case 'Healthy':
      return 'var(--health-healthy)'
    case 'Progressing':
      return 'var(--health-progressing)'
    case 'Degraded':
      return 'var(--health-degraded)'
    case 'Suspended':
      return 'var(--health-suspended)'
    default:
      return 'var(--health-unknown)'
  }
}

// The vivid hues are below the 4.5:1 WCAG contrast for text on the light theme. Text uses the
// darker `*-text` colors. Dots, fills, and borders need only 3:1 and use healthColor.
export function healthTextColor(h: Health): string {
  switch (h) {
    case 'Progressing':
      return 'var(--progressing-text)'
    case 'Degraded':
      return 'var(--degraded-text)'
    case 'Suspended':
      return 'var(--caution-text)'
    default:
      return healthColor(h)
  }
}
