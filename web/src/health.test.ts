import { describe, it, expect } from 'vitest'
import { HEALTH_ORDER, healthSeverity, healthHint, healthColor, healthTextColor, worstNonHealthy } from './health'
import type { Health } from './types'

describe('health mappings', () => {
  it('orders severity troubled-first (Degraded highest, Healthy lowest)', () => {
    // The arrow keys and the favicon use this order.
    const bySeverity = [...HEALTH_ORDER].sort((a, b) => healthSeverity[b] - healthSeverity[a])
    expect(bySeverity).toEqual(['Degraded', 'Progressing', 'Unknown', 'Suspended', 'Healthy'])
  })

  it('maps each state to its own health CSS variable', () => {
    expect(healthColor('Healthy')).toBe('var(--health-healthy)')
    expect(healthColor('Progressing')).toBe('var(--health-progressing)')
    expect(healthColor('Degraded')).toBe('var(--health-degraded)')
    expect(healthColor('Suspended')).toBe('var(--health-suspended)')
    expect(healthColor('Unknown')).toBe('var(--health-unknown)')
  })

  it('routes troubled-state TEXT through the darker text inks, graphics colours otherwise', () => {
    expect(healthTextColor('Degraded')).toBe('var(--degraded-text)')
    expect(healthTextColor('Progressing')).toBe('var(--progressing-text)')
    expect(healthTextColor('Suspended')).toBe('var(--caution-text)')
    expect(healthTextColor('Healthy')).toBe(healthColor('Healthy'))
    expect(healthTextColor('Unknown')).toBe(healthColor('Unknown'))
  })

  it('falls back to the unknown colour for an unexpected value', () => {
    // A newer server can send a value that this client does not know.
    expect(healthColor('Bogus' as Health)).toBe('var(--health-unknown)')
  })

  // A new Health value must get a hint, a severity, and its own color.
  it('fully and distinctly maps every state in HEALTH_ORDER', () => {
    const colours = new Set<string>()
    for (const h of HEALTH_ORDER) {
      expect(healthSeverity[h]).toBeTypeOf('number')
      expect(healthHint[h]).toBeTruthy()
      expect(healthHint[h].toLowerCase()).toContain(h.toLowerCase())
      colours.add(healthColor(h))
    }
    expect(colours.size).toBe(HEALTH_ORDER.length)
  })

  describe('worstNonHealthy', () => {
    it('returns null when empty or every state is Healthy', () => {
      expect(worstNonHealthy([])).toBe(null)
      expect(worstNonHealthy(['Healthy', 'Healthy'])).toBe(null)
    })

    it('picks the most-severe non-Healthy state, ignoring Healthy', () => {
      expect(worstNonHealthy(['Healthy', 'Progressing', 'Degraded'])).toBe('Degraded')
      expect(worstNonHealthy(['Unknown', 'Progressing'])).toBe('Progressing')
      expect(worstNonHealthy(['Suspended', 'Healthy'])).toBe('Suspended')
    })
  })
})
