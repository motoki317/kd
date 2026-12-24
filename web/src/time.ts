// One unit only, such as "2y" where kubectl prints "2y45d". Clock skew can put a timestamp in the
// future, which gives "0s".
export function relativeAge(iso: string, now: Date = new Date()): string {
  const then = new Date(iso).getTime()
  if (Number.isNaN(then)) return ''
  const secs = Math.max(0, Math.floor((now.getTime() - then) / 1000))
  if (secs < 60) return `${secs}s`
  const mins = Math.floor(secs / 60)
  if (mins < 60) return `${mins}m`
  const hours = Math.floor(mins / 60)
  if (hours < 24) return `${hours}h`
  const days = Math.floor(hours / 24)
  if (days < 365) return `${days}d`
  return `${Math.floor(days / 365)}y`
}

// For future timestamps, such as a certificate's expiry. A past time gives "0s", so the caller must
// show the expiry in another way.
export function relativeUntil(iso: string, now: Date = new Date()): string {
  const then = new Date(iso).getTime()
  if (Number.isNaN(then)) return ''
  return relativeAge(now.toISOString(), new Date(then))
}
