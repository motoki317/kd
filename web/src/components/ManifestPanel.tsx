import { createEffect, createMemo, createSignal, For, Show } from 'solid-js'
import { fetchResource, isForbidden, type ManifestFormat } from '../api'
import { splitByMatch } from '../logs'
import { computeFolds, mergeMatchRuns, splitManifestLines, type FoldRegion, type ManifestLine, type MatchRun, type Span } from '../manifestSyntax'
import { nextRovingIndex } from '../rovingFocus'
import CopyButton from './CopyButton'

// Longer manifests, such as a bundled CRD, are not highlighted, so that the panel stays responsive.
const SYNTAX_MAX = 200_000
// The index is data, because <For> reuses rows and would not reset a counter in the render code.
interface IndexedRun extends MatchRun {
  matchIndex: number
}
// No fold state here: a new row object rebuilds the highlighted spans of the line.
interface Row {
  indent: number
  runs: IndexedRun[]
}
const EMPTY_FOLDS: ReadonlySet<number> = new Set()
function renderSpan(s: Span) {
  return s.type === 'plain' ? s.text : <span class={`mf-${s.type}`}>{s.text}</span>
}

export default function ManifestPanel(props: {
  resKey: { ctx: string; ns: string; kind: string; name: string } | null
  nodeId?: string
  active: boolean
}) {
  // Fetched before the tab opens, so that switching tabs is instant.
  const [format, setFormat] = createSignal<ManifestFormat>('yaml')
  const formatRefs: Partial<Record<ManifestFormat, HTMLButtonElement>> = {}
  const request = createMemo(() => (props.resKey ? { ...props.resKey, format: format() } : null))
  const response = createMemo(() => {
    const r = request()
    return r ? fetchResource(r.ctx, r.ns, r.kind, r.name, r.format) : null
  })
  // Null while the request loads. A plain signal, because the find field and the copy button read it
  // too, and a read of the pending response there would suspend the whole drawer.
  const [detail, setDetail] = createSignal<{ text?: string; error?: unknown } | null>(() => {
    request()
    return null
  })
  createEffect(response, {
    effect: (text) => {
      if (text !== null) setDetail({ text })
    },
    error: (error) => {
      setDetail({ error })
    },
  })
  const [manifestQuery, setManifestQuery] = createSignal('')
  const [manifestMatchIdx, setManifestMatchIdx] = createSignal(0)
  const [collapsed, setCollapsed] = createSignal<ReadonlySet<number>>(EMPTY_FOLDS)
  const toggleFold = (line: number) =>
    setCollapsed((prev) => {
      const next = new Set(prev)
      next.has(line) ? next.delete(line) : next.add(line)
      return next
    })
  let sectionEl: HTMLElement | undefined
  createEffect(
    () => props.nodeId,
    () => {
      setManifestQuery('')
      setManifestMatchIdx(0)
      setCollapsed(EMPTY_FOLDS)
      const mp = sectionEl?.querySelector('.manifest') as HTMLElement | null
      if (mp) mp.scrollTop = 0
    },
  )
  // YAML and JSON have different lines, so line and match indexes do not carry over.
  createEffect(format, () => {
    setCollapsed(EMPTY_FOLDS)
    setManifestMatchIdx(0)
  }, { defer: true })
  // Keeps the last text while the other format loads, so the match count does not flash "no matches".
  const manifestText = createMemo<string>((prev) => {
    const d = detail()
    return d ? (d.text ?? '') : (prev ?? '')
  })
  const lines = createMemo<ManifestLine[]>(() => {
    const text = manifestText()
    if (text === '') return []
    if (text.length > SYNTAX_MAX) return text.split('\n').map((t) => ({ text: t, tokens: [{ text: t, type: 'plain' as const }] }))
    return splitManifestLines(text, format())
  })
  const foldByHeader = createMemo(() => {
    const m = new Map<number, FoldRegion>()
    for (const r of computeFolds(lines().map((l) => l.text))) m.set(r.header, r)
    return m
  })
  const rows = createMemo<Row[]>(() => {
    const q = manifestQuery()
    let mi = 0
    return lines().map(({ text, tokens }) => ({
      indent: text.length - text.trimStart().length,
      runs: mergeMatchRuns(tokens, splitByMatch(text, q)).map((r) => ({ ...r, matchIndex: r.match ? mi++ : -1 })),
    }))
  })
  // A search opens all folds, so that no match stays hidden.
  const activeFolds = createMemo(() => (manifestQuery() ? EMPTY_FOLDS : collapsed()))
  // Hidden, not removed, so that a selection across a fold copies its text.
  const hiddenLines = createMemo<ReadonlySet<number>>(() => {
    const hidden = new Set<number>()
    for (const header of activeFolds()) {
      const end = foldByHeader().get(header)?.end ?? header
      for (let i = header + 1; i <= end; i++) hidden.add(i)
    }
    return hidden
  })
  // The find text has no newline, so this equals the sum of the per-line matches.
  const manifestMatchCount = createMemo(() => (manifestQuery() ? splitByMatch(manifestText(), manifestQuery()).filter((s) => s.match).length : 0))
  let manifestPre: HTMLPreElement | undefined
  function scrollManifestMatch(idx: number) {
    if (!manifestPre) return
    const marks = manifestPre.querySelectorAll<HTMLElement>('mark.manifest-match')
    const target = marks[idx]
    if (target) target.scrollIntoView({ block: 'center', behavior: 'smooth' })
  }
  function stepMatch(dir: 1 | -1) {
    const total = manifestMatchCount()
    if (total === 0) return
    const next = (manifestMatchIdx() + dir + total) % total
    setManifestMatchIdx(next)
    scrollManifestMatch(next)
  }
  createEffect(manifestQuery, () => {
    setManifestMatchIdx(0)
    scrollManifestMatch(0)
  })

  return (
    <section
      class={['manifest-section', { hidden: !props.active }]}
      ref={sectionEl}
      role="tabpanel"
      id="drawer-tabpanel-manifest"
      aria-labelledby="drawer-tab-manifest"
    >
      <div class="manifest-head">
        <span
          class="manifest-format"
          role="radiogroup"
          aria-label="Manifest format"
          onKeyDown={(e) => {
            const ids: ManifestFormat[] = ['yaml', 'json']
            const i = nextRovingIndex(e.key, ids.indexOf(format()), ids.length)
            if (i === null) return
            e.preventDefault()
            setFormat(ids[i])
            formatRefs[ids[i]]?.focus()
          }}
        >
          <For each={['yaml', 'json'] as const}>
            {(f) => (
              <button
                ref={(el) => (formatRefs[f] = el)}
                role="radio"
                aria-checked={`${format() === f}`}
                tabindex={format() === f ? 0 : -1}
                class={{ active: format() === f }}
                onClick={() => setFormat(f)}
              >
                {f.toUpperCase()}
              </button>
            )}
          </For>
        </span>
        <input
          class="manifest-find"
          placeholder="find in manifest…"
          aria-label="Find in manifest"
          value={manifestQuery()}
          onInput={(e) => setManifestQuery(e.currentTarget.value)}
          onKeyDown={(e) => {
            if (e.key === 'Escape') {
              if (manifestQuery()) setManifestQuery('')
              else (e.currentTarget as HTMLInputElement).blur()
            }
            else if (e.key === 'Enter') {
              e.preventDefault()
              stepMatch(e.shiftKey ? -1 : 1)
            }
          }}
        />
        <Show when={manifestQuery()}>
          <span class={['manifest-find-count', { none: manifestMatchCount() === 0 }]}>
            {manifestMatchCount() === 0
              ? 'no matches'
              : `${manifestMatchIdx() + 1}/${manifestMatchCount()}`}
          </span>
        </Show>
        <CopyButton text={manifestText} disabled={!detail()?.text} title="Copy manifest" />
      </div>
      <Show when={detail()} fallback={<div class="drawer-loading">loading…</div>}>
        <Show
          when={detail()?.text !== undefined}
          fallback={
            <div class="drawer-loading">
              {isForbidden(detail()?.error) ? 'Access denied — your kd role can\'t read this manifest.' : 'unavailable'}
            </div>
          }
        >
          <pre class="manifest" ref={manifestPre} tabindex="0">
            {/* Keyed by position: rows() returns new objects on each edit, and rebuilding all rows
                resets the scroll position. */}
            <For each={rows()} keyed={false}>
              {(row, i) => {
                const region = () => foldByHeader().get(i)
                const isCollapsed = () => activeFolds().has(i)
                const isHidden = () => hiddenLines().has(i)
                return (
                <div
                  class={['mf-row', { 'mf-collapsed': isCollapsed(), 'mf-hidden': isHidden() }]}
                  aria-hidden={isHidden() ? 'true' : undefined}
                  style={{ '--mf-indent': row().indent }}
                >
                  <button
                    class={['mf-fold', { 'mf-fold-leaf': !region() }]}
                    tabindex={-1}
                    aria-hidden={`${!region()}`}
                    aria-label={isCollapsed() ? 'Expand field' : 'Collapse field'}
                    aria-expanded={region() ? `${!isCollapsed()}` : undefined}
                    onClick={() => region() && toggleFold(i)}
                  >
                    {region() ? (isCollapsed() ? '▸' : '▾') : ''}
                  </button>
                  <span class="mf-line-content">
                    <For each={row().runs}>
                      {(run) =>
                        run.match ? (
                          <mark class={['manifest-match', { current: run.matchIndex === manifestMatchIdx() }]}>
                            <For each={run.spans}>{(s) => renderSpan(s)}</For>
                          </mark>
                        ) : (
                          <For each={run.spans}>{(s) => renderSpan(s)}</For>
                        )
                      }
                    </For>
                    <Show when={isCollapsed() && region()}>
                      {(r) => (
                        <button class="mf-more" tabindex={-1} title={`${r().hiddenCount} lines hidden`} onClick={() => toggleFold(i)}>
                          {`⋯ ${r().hiddenCount} lines`}
                        </button>
                      )}
                    </Show>
                  </span>
                </div>
                )
              }}
            </For>
          </pre>
        </Show>
      </Show>
    </section>
  )
}
