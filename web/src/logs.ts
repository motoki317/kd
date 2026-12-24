import type { LogEntry } from './api'

export type LogLevel = 'error' | 'warn' | 'info' | 'debug'

// Must match defaultLogContainer in internal/api/logstream.go, so that the picker names the
// container that the server streams. In an Argo Workflows Pod the `wait` sidecar is listed first,
// and `main` does the work.
export function defaultLogContainer(containers: string[]): string {
  return containers.includes('main') ? 'main' : (containers[0] ?? '')
}

function classifyLevel(word: string): LogLevel {
  const w = word.toLowerCase()
  if (w === 'error' || w === 'err' || w === 'fatal' || w === 'panic') return 'error'
  if (w === 'warn' || w === 'warning') return 'warn'
  if (w === 'debug' || w === 'trace') return 'debug'
  return 'info'
}

// Returns null when unsure: a badge on ordinary prose is worse than no badge.
export function parseLogLevel(line: string): LogLevel | null {
  const head = line.slice(0, 64)
  const klog = /^[EWIF]\d{4}\s/.exec(head)
  if (klog) {
    const c = head[0]
    return c === 'E' || c === 'F' ? 'error' : c === 'W' ? 'warn' : 'info'
  }
  // In a JSON line the level can follow a long message (pino, bunyan), so scan the whole line. The
  // `level:value` shape does not occur in prose.
  const kvScope = line.charCodeAt(0) === 123 /* { */ ? line : head
  const kv = /\b(?:lvl|level|severity)"?\s*[:=]\s*"?(error|err|fatal|panic|warn|warning|info|debug|trace)\b/i.exec(kvScope)
  if (kv) return classifyLevel(kv[1])
  // Only near the start: deeper in the line, "ERROR" is usually prose.
  const tok = /(?:^|[\s[(])(ERROR|ERR|FATAL|PANIC|WARN|WARNING|INFO|DEBUG|TRACE)(?:[\s\])]|:)/.exec(head)
  if (tok) return classifyLevel(tok[1])
  // A level word of any case, at the start or after a timestamp, as VictoriaMetrics and zap print
  // it. "returned an error" does not match, because it starts with neither.
  const positional = /^(?:[0-9][0-9:.,T/+\-Z]*[ \t]+){0,2}(error|err|fatal|panic|warn|warning|info|debug|trace)(?=[ \t:]|$)/i.exec(head)
  if (positional) return classifyLevel(positional[1])
  return null
}

// Splits the message from the other fields so that the viewer can show it first. Returns null
// without a string message, instead of guessing which field it is.
const JSON_MSG_KEYS = ['message', 'msg', 'log'] as const
// The level badge and the time column already show these.
const JSON_DROP_KEYS = new Set(['message', 'msg', 'log', 'level', 'lvl', 'severity', 'log.level', '@timestamp', 'timestamp', 'time', 'ts'])

export function parseJsonLog(line: string): { message: string; extras: string } | null {
  const t = line.trimStart()
  if (t[0] !== '{') return null // Most lines are not JSON, so skip the parser.
  let obj: unknown
  try {
    obj = JSON.parse(t)
  } catch {
    return null
  }
  if (!obj || typeof obj !== 'object' || Array.isArray(obj)) return null
  const rec = obj as Record<string, unknown>
  const msgKey = JSON_MSG_KEYS.find((k) => typeof rec[k] === 'string')
  if (!msgKey) return null
  const extras = Object.keys(rec)
    .filter((k) => !JSON_DROP_KEYS.has(k))
    .map((k) => `${k}=${typeof rec[k] === 'string' ? rec[k] : JSON.stringify(rec[k])}`)
    .join(' ')
  return { message: rec[msgKey] as string, extras }
}

// The same split for logfmt. The line must start with `key=` and have a message field, so that
// prose with one `foo=bar` stays raw.
const LOGFMT_PAIR = /([A-Za-z0-9_.\-]+)=("(?:[^"\\]|\\.)*"|[^\s"]*)/g

export function parseLogfmtLog(line: string): { message: string; extras: string } | null {
  const t = line.trimStart()
  if (!/^[A-Za-z0-9_.\-]+=/.test(t)) return null
  const pairs: Array<[string, string]> = []
  LOGFMT_PAIR.lastIndex = 0
  for (let m = LOGFMT_PAIR.exec(t); m; m = LOGFMT_PAIR.exec(t)) {
    let val = m[2]
    if (val.length >= 2 && val[0] === '"') val = val.slice(1, -1).replace(/\\(.)/g, '$1')
    pairs.push([m[1], val])
  }
  const msg = pairs.find(([k]) => (JSON_MSG_KEYS as readonly string[]).includes(k))
  if (!msg) return null
  const extras = pairs
    .filter(([k]) => !JSON_DROP_KEYS.has(k))
    .map(([k, v]) => `${k}=${v}`)
    .join(' ')
  return { message: msg[1], extras }
}

// Cuts the string instead of parsing a Date, so that the time stays in UTC as in `kubectl logs
// --timestamps`.
export function formatLogTime(raw: string): string {
  const m = /T(\d{2}:\d{2}:\d{2})(?:\.(\d+))?/.exec(raw)
  if (!m) return raw
  return m[2] ? `${m[1]}.${m[2].slice(0, 3)}` : m[1]
}

// Lines without a detected level always stay, because they include the stack trace of an error.
export function filterLogLines(
  lines: LogEntry[],
  query: string,
  caseSensitive = false,
  hiddenLevels?: Set<LogLevel>,
): LogEntry[] {
  const raw = query.trim()
  const hideLevels = !!hiddenLevels && hiddenLevels.size > 0
  if (!raw && !hideLevels) return lines
  const q = caseSensitive ? raw : raw.toLowerCase()
  return lines.filter((l) => {
    if (hideLevels) {
      const lvl = parseLogLevel(l.line)
      if (lvl && hiddenLevels!.has(lvl)) return false
    }
    if (!raw) return true
    return caseSensitive ? l.line.includes(raw) : l.line.toLowerCase().includes(q)
  })
}

export function splitByMatch(line: string, query: string, caseSensitive = false): Array<{ text: string; match: boolean }> {
  const q = query.trim()
  if (!q) return [{ text: line, match: false }]
  const needle = caseSensitive ? q : q.toLowerCase()
  const hay = caseSensitive ? line : line.toLowerCase()
  const out: Array<{ text: string; match: boolean }> = []
  let i = 0
  while (i < line.length) {
    const idx = hay.indexOf(needle, i)
    if (idx < 0) {
      out.push({ text: line.slice(i), match: false })
      break
    }
    if (idx > i) out.push({ text: line.slice(i, idx), match: false })
    out.push({ text: line.slice(idx, idx + q.length), match: true })
    i = idx + q.length
  }
  return out
}
