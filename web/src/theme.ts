import { readPref, writePref } from './prefs'

export type ThemePref = 'system' | 'light' | 'dark'

const STORAGE_KEY = 'kd:theme'
const ORDER: ThemePref[] = ['system', 'light', 'dark']

export function loadThemePref(): ThemePref {
  // Via the private-mode-safe pref helper: reading localStorage throws in some browsers, and this
  // runs at first paint (initTheme) where an exception would blank the page before render.
  return readPref(STORAGE_KEY, 'system', ORDER)
}

export function saveThemePref(pref: ThemePref): void {
  writePref(STORAGE_KEY, pref)
}

export function nextThemePref(pref: ThemePref): ThemePref {
  return ORDER[(ORDER.indexOf(pref) + 1) % ORDER.length]
}

export function resolveTheme(pref: ThemePref, prefersDark: boolean): 'light' | 'dark' {
  return pref === 'system' ? (prefersDark ? 'dark' : 'light') : pref
}

function prefersDark(): boolean {
  return typeof matchMedia === 'function' && matchMedia('(prefers-color-scheme: dark)').matches
}

// A single CSS attribute lets explicit and OS-selected themes share the same color rules.
export function applyTheme(pref: ThemePref): void {
  document.documentElement.dataset.theme = resolveTheme(pref, prefersDark())
}

// Set the scheme before rendering to avoid a flash of the wrong theme.
export function initTheme(): void {
  applyTheme(loadThemePref())
}
