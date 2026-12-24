// Colors the manifest tab. A small scanner is enough because the server generates the text with
// sigs.k8s.io/yaml and json.MarshalIndent: no comments, anchors, tags, or document markers. A
// highlighter library would add tens of KB, and its HTML output cannot be combined with the search
// <mark>.
//
// The token texts joined together must equal the input. A wrong color is harmless, but a lost
// character corrupts the manifest.

export type TokType = 'key' | 'string' | 'number' | 'keyword' | 'punct' | 'plain'
export interface Token {
  text: string
  type: TokType
}

const NUM_RE = /^-?(?:0|[1-9]\d*)(?:\.\d+)?(?:[eE][+-]?\d+)?$/
// `|` or `>`, with an optional chomping sign and indent digit.
const BLOCK_RE = /^[|>][+-]?\d*$/
// Sticky, so that the scanner does not slice a large source for each token.
const JSON_NUM_RE = /-?(?:0|[1-9]\d*)(?:\.\d+)?(?:[eE][+-]?\d+)?/y

export function tokenizeManifest(text: string, format: 'yaml' | 'json'): Token[] {
  return format === 'json' ? tokenizeJson(text) : tokenizeYaml(text)
}

function leadingSpaces(s: string): number {
  let i = 0
  while (i < s.length && s[i] === ' ') i++
  return i
}

// Block-style YAML needs only one state across lines: after `key: |`, each line indented deeper
// than the key is string content.
function tokenizeYaml(text: string): Token[] {
  const out: Token[] = []
  const lines = text.split('\n')
  // null outside a block scalar
  let blockIndent: number | null = null
  for (let i = 0; i < lines.length; i++) {
    const line = lines[i]
    if (blockIndent !== null) {
      const blank = line.trim() === ''
      if (blank || leadingSpaces(line) > blockIndent) {
        if (line.length) out.push({ text: line, type: 'string' })
        if (i < lines.length - 1) out.push({ text: '\n', type: 'plain' })
        continue
      }
      blockIndent = null
    }
    blockIndent = tokenizeYamlLine(line, out)
    if (i < lines.length - 1) out.push({ text: '\n', type: 'plain' })
  }
  return out
}

// Returns the indent when the line opens a block scalar, else null.
function tokenizeYamlLine(line: string, out: Token[]): number | null {
  if (line === '') return null
  const indent = leadingSpaces(line)
  if (indent) out.push({ text: line.slice(0, indent), type: 'plain' })
  let rest = line.slice(indent)
  // "- " can repeat on one line, for a list of lists.
  while (rest === '-' || rest.startsWith('- ')) {
    if (rest === '-') {
      out.push({ text: '-', type: 'punct' })
      return null
    }
    out.push({ text: '- ', type: 'punct' })
    rest = rest.slice(2)
  }
  if (rest === '') return null
  const sep = findKeyColon(rest)
  if (sep < 0) {
    // A list item without a key.
    return tokenizeYamlValue(rest, out) ? indent : null
  }
  const keyText = rest.slice(0, sep)
  if (keyText) out.push({ text: keyText, type: 'key' })
  out.push({ text: ':', type: 'punct' })
  return tokenizeYamlValue(rest.slice(sep + 1), out) ? indent : null
}

// A key separator is followed by a space or the end of the line. The colon in `nginx:1.25` is not.
function findKeyColon(s: string): number {
  let quote = ''
  for (let i = 0; i < s.length; i++) {
    const c = s[i]
    if (quote) {
      if (c === quote) quote = ''
      continue
    }
    if (c === '"' || c === "'") quote = c
    else if (c === ':' && (i + 1 >= s.length || s[i + 1] === ' ')) return i
  }
  return -1
}

// Returns true for a block scalar indicator.
function tokenizeYamlValue(v: string, out: Token[]): boolean {
  if (v === '') return false
  const ws = leadingSpaces(v)
  if (ws) out.push({ text: v.slice(0, ws), type: 'plain' })
  const t = v.slice(ws)
  if (t === '') return false
  if (BLOCK_RE.test(t)) {
    out.push({ text: t, type: 'punct' })
    return true
  }
  if (t === '{}' || t === '[]') {
    out.push({ text: t, type: 'punct' })
    return false
  }
  if (t[0] === '"' || t[0] === "'") {
    const end = quotedEnd(t)
    out.push({ text: t.slice(0, end), type: 'string' })
    if (end < t.length) out.push({ text: t.slice(end), type: 'plain' })
    return false
  }
  if (NUM_RE.test(t)) out.push({ text: t, type: 'number' })
  else if (t === 'true' || t === 'false' || t === 'null' || t === '~') out.push({ text: t, type: 'keyword' })
  else out.push({ text: t, type: 'string' })
  return false
}

// Returns the full length when the quote never closes, so that no character is lost.
function quotedEnd(t: string): number {
  const q = t[0]
  for (let i = 1; i < t.length; i++) {
    if (q === '"' && t[i] === '\\') {
      i++
      continue
    }
    if (t[i] === q) return i + 1
  }
  return t.length
}

function tokenizeJson(text: string): Token[] {
  const out: Token[] = []
  const n = text.length
  let i = 0
  while (i < n) {
    const c = text[i]
    if (c === ' ' || c === '\n' || c === '\t' || c === '\r') {
      let j = i + 1
      while (j < n && (text[j] === ' ' || text[j] === '\n' || text[j] === '\t' || text[j] === '\r')) j++
      out.push({ text: text.slice(i, j), type: 'plain' })
      i = j
    } else if (c === '"') {
      let j = i + 1
      while (j < n) {
        if (text[j] === '\\') {
          j += 2
          continue
        }
        if (text[j] === '"') {
          j++
          break
        }
        j++
      }
      let k = j
      while (k < n && (text[k] === ' ' || text[k] === '\n' || text[k] === '\t' || text[k] === '\r')) k++
      out.push({ text: text.slice(i, j), type: text[k] === ':' ? 'key' : 'string' })
      i = j
    } else if (c === '-' || (c >= '0' && c <= '9')) {
      JSON_NUM_RE.lastIndex = i
      const m = JSON_NUM_RE.exec(text)
      if (m && m.index === i) {
        out.push({ text: m[0], type: 'number' })
        i += m[0].length
      } else {
        out.push({ text: c, type: 'plain' })
        i++
      }
    } else if (text.startsWith('true', i)) {
      out.push({ text: 'true', type: 'keyword' })
      i += 4
    } else if (text.startsWith('false', i)) {
      out.push({ text: 'false', type: 'keyword' })
      i += 5
    } else if (text.startsWith('null', i)) {
      out.push({ text: 'null', type: 'keyword' })
      i += 4
    } else if (c === '{' || c === '}' || c === '[' || c === ']' || c === ':' || c === ',') {
      out.push({ text: c, type: 'punct' })
      i++
    } else {
      out.push({ text: c, type: 'plain' })
      i++
    }
  }
  return out
}

export interface ManifestLine {
  text: string
  tokens: Token[]
}

// A token can span lines: JSON whitespace contains the newline and the next indent.
export function splitManifestLines(text: string, format: 'yaml' | 'json'): ManifestLine[] {
  const lines: ManifestLine[] = [{ text: '', tokens: [] }]
  for (const tok of tokenizeManifest(text, format)) {
    const parts = tok.text.split('\n')
    for (let p = 0; p < parts.length; p++) {
      if (p > 0) lines.push({ text: '', tokens: [] })
      if (parts[p] !== '') {
        const cur = lines[lines.length - 1]
        cur.tokens.push({ text: parts[p], type: tok.type })
        cur.text += parts[p]
      }
    }
  }
  return lines
}

// Collapsing hides the lines from header+1 to end.
export interface FoldRegion {
  header: number
  end: number
  hiddenCount: number
}

interface LineMeta {
  indent: number
  blank: boolean
  seq: boolean
}
function lineMeta(text: string): LineMeta {
  const indent = leadingSpaces(text)
  const t = text.slice(indent)
  return { indent, blank: t === '', seq: t === '-' || t.startsWith('- ') }
}

// Folds by indentation. The YAML marshaler puts list items at the indent of their parent key, so a
// key is also a header when a `-` follows at the same indent. A list item is not, or it would
// swallow its siblings. Trailing blank lines stay outside the region.
export function computeFolds(lineTexts: string[]): FoldRegion[] {
  const meta = lineTexts.map(lineMeta)
  const inside = (m: LineMeta, header: LineMeta) =>
    m.indent > header.indent || (m.indent === header.indent && m.seq && !header.seq)
  const regions: FoldRegion[] = []
  for (let i = 0; i < meta.length; i++) {
    if (meta[i].blank) continue
    let j = i + 1
    while (j < meta.length && meta[j].blank) j++
    if (j >= meta.length || !inside(meta[j], meta[i])) continue
    let last = -1
    for (let k = j; k < meta.length; k++) {
      if (meta[k].blank) continue
      if (!inside(meta[k], meta[i])) break
      last = k
    }
    if (last >= i + 1) regions.push({ header: i, end: last, hiddenCount: last - i })
  }
  return regions
}

export interface Span {
  text: string
  type: TokType
}
export interface MatchRun {
  match: boolean
  spans: Span[]
}

// Both inputs cover the same text, so one pass can cut the tokens at the edges of each run. Runs
// stay on the outside because the find count and scroll need one <mark> per match.
export function mergeMatchRuns(tokens: Token[], runs: Array<{ text: string; match: boolean }>): MatchRun[] {
  const out: MatchRun[] = []
  let ti = 0
  let to = 0 // offset in the current token
  for (const run of runs) {
    let remaining = run.text.length
    const spans: Span[] = []
    while (remaining > 0 && ti < tokens.length) {
      const tok = tokens[ti]
      const take = Math.min(tok.text.length - to, remaining)
      spans.push({ text: tok.text.slice(to, to + take), type: tok.type })
      to += take
      remaining -= take
      if (to >= tok.text.length) {
        ti++
        to = 0
      }
    }
    out.push({ match: run.match, spans })
  }
  return out
}
