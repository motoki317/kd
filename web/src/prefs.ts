// Use these for every `kd:*` preference. localStorage can throw in private mode or when policy
// disables it, and an uncaught error in an effect stops the whole app.

// A stored value can come from an older version, so check it.
export function readPref<T extends string>(key: string, fallback: T, allowed: readonly T[]): T {
  const v = readRawPref(key)
  return v !== null && (allowed as readonly string[]).includes(v) ? (v as T) : fallback
}

export function readRawPref(key: string): string | null {
  try {
    return localStorage.getItem(key)
  } catch {
    return null
  }
}

export function writePref(key: string, value: string): void {
  try {
    localStorage.setItem(key, value)
  } catch {
    /* the preference is only lost on reload */
  }
}
