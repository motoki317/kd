import { readFileSync } from 'node:fs'
import { expect, it } from 'vitest'
import { NARROW_SCREEN_QUERY } from '../src/screen'

it.each([
  ['layout', '.body:not(.sidebar-collapsed) .sidebar'],
  ['topbar', '.topbar'],
])('%s switches layout at the same breakpoint as the phone controls', (name, selector) => {
  const sheet = new CSSStyleSheet()
  sheet.replaceSync(readFileSync(`src/styles/${name}.css`, 'utf8'))
  const queries = Array.from(sheet.cssRules)
    .filter((rule): rule is CSSMediaRule => rule instanceof CSSMediaRule)
    .filter(rule => Array.from(rule.cssRules).some(child => child instanceof CSSStyleRule && child.selectorText === selector))
    .map(rule => rule.conditionText)
  expect(queries).toContain(NARROW_SCREEN_QUERY)
})
