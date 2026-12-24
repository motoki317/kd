import { createEffect, createMemo, createSignal, For, Show, untrack } from 'solid-js'
import { streamLogs, type LogEntry } from '../api'
import { ansiStyleToCss, hasAnsi, parseAnsi } from '../ansi'
import { readRawPref, writePref } from '../prefs'
import { defaultLogContainer, filterLogLines, formatLogTime, parseJsonLog, parseLogfmtLog, parseLogLevel, splitByMatch, type LogLevel } from '../logs'
import { middleTruncate } from '../names'
import { createLogResume, LOG_BUFFER_CAPACITY } from '../logResume'
import CopyButton from './CopyButton'

interface Props {
  ctx: string
  namespace: string
  kind: string
  name: string
  aggregated: boolean
  containers: string[]
  initContainers?: string[]
  ephemeralContainers?: string[]
  restarts: number
  status?: string
  neverRan?: boolean
  // The viewer stays mounted while hidden, so that the stream continues.
  visible?: boolean
}

export default function LogViewer(props: Props) {
  // Includes the namespace, because a cluster-wide view can hold Pods with the same name.
  const target = createMemo(
    () => ({ ctx: props.ctx, namespace: props.namespace, kind: props.kind, name: props.name }),
    { equals: (a, b) => a.ctx === b.ctx && a.namespace === b.namespace && a.kind === b.kind && a.name === b.name },
  )
  const [lines, setLines] = createSignal<LogEntry[]>([])
  const [error, setError] = createSignal(false)
  // Only the `previous` dump completes. Without lines, it means that the container wrote nothing.
  const [completed, setCompleted] = createSignal(false)
  const [gone, setGone] = createSignal(false)
  // A finished run without lines never gets any. Compare exact statuses, because the status of an
  // evicted Pod contains free text from the kubelet.
  const finishedRun = () => ['Succeeded', 'Failed', 'Complete', 'Error'].includes(props.status ?? '')
  const [pinned, setPinned] = createSignal(true)
  const [unseenLines, setUnseenLines] = createSignal(0)
  const containerCount = () => props.containers.length + (props.initContainers?.length ?? 0) + (props.ephemeralContainers?.length ?? 0)
  // All containers, because one container often fails because of another. In an Argo Workflows step
  // (`main`), the executor sidecars add only noise.
  const initialContainer = () =>
    !props.aggregated && containerCount() > 1 && !props.containers.includes('main')
      ? ALL_CONTAINERS
      : defaultLogContainer(props.containers)
  // Only the target resets it: a debug container that joins must not discard the user's choice.
  const [container, setContainer] = createSignal(() => {
    target()
    return untrack(initialContainer)
  })
  const combined = createMemo(() => container() === ALL_CONTAINERS)
  const grouped = createMemo(() => props.aggregated || combined())
  const groupKey = (l: LogEntry) => (combined() ? l.container ?? '' : l.pod)
  const groupNoun = () => (combined() ? 'container' : 'pod')
  const [previous, setPrevious] = createSignal(() => {
    target()
    return false
  })
  const [filter, setFilter] = createSignal('')
  const [caseSensitive, setCaseSensitive] = createSignal(false)
  const Highlighted = (p: { text: string }) => (
    <For each={splitByMatch(p.text, filter(), caseSensitive())}>
      {(s) => (s.match ? <mark class="log-match">{s.text}</mark> : <>{s.text}</>)}
    </For>
  )
  const [timestamps, setTimestamps] = createSignal(false)
  // The merged view is ordered by time, which makes no sense to a reader without timestamps. This runs
  // only on the change, so the user can still turn them off.
  createEffect(combined, (c) => { if (c) setTimestamps(true) })
  const [wrap, setWrap] = createSignal(readRawPref('kd:logsWrap') !== '0')
  const toggleWrap = () =>
    setWrap((w) => {
      writePref('kd:logsWrap', w ? '0' : '1')
      return !w
    })
  const [hiddenLevels, setHiddenLevels] = createSignal<Set<LogLevel>>(
    new Set((readRawPref('kd:logsHideLevels') || '').split(',').filter(Boolean) as LogLevel[]),
  )
  const toggleLevel = (lvl: LogLevel) =>
    setHiddenLevels((prev) => {
      const next = new Set(prev)
      next.has(lvl) ? next.delete(lvl) : next.add(lvl)
      writePref('kd:logsHideLevels', [...next].join(','))
      return next
    })
  // Not persisted, because Pod names change with each rollout.
  const [hiddenGroups, setHiddenGroups] = createSignal<Set<string>>(new Set<string>())
  const presentGroups = createMemo(() => {
    if (!grouped()) return [] as string[]
    const seen = new Set<string>()
    for (const l of lines()) {
      const g = groupKey(l)
      if (g) seen.add(g)
    }
    return [...seen].sort()
  })
  const toggleGroup = (key: string) =>
    setHiddenGroups((prev) => {
      const next = new Set(prev)
      next.has(key) ? next.delete(key) : next.add(key)
      return next
    })
  const soloGroup = (key: string) =>
    setHiddenGroups((prev) => {
      const others = presentGroups().filter((p) => p !== key)
      const alreadySolo = prev.size === others.length && others.every((p) => prev.has(p))
      return alreadySolo ? new Set<string>() : new Set(others)
    })
  const visibleLines = createMemo(() => {
    const hg = hiddenGroups()
    let base = hg.size ? lines().filter((l) => !hg.has(groupKey(l))) : lines()
    // Each source sends its old lines as one batch, so order the lines by time.
    if (grouped()) base = [...base].sort((a, b) => (a.time ?? '').localeCompare(b.time ?? ''))
    return filterLogLines(base, filter(), caseSensitive(), hiddenLevels())
  })
  const filtering = createMemo(() => !!filter() || hiddenLevels().size > 0 || hiddenGroups().size > 0)
  const clearLogFilters = () => {
    setFilter('')
    setCaseSensitive(false)
    setHiddenLevels(new Set<LogLevel>())
    writePref('kd:logsHideLevels', '')
    setHiddenGroups(new Set<string>())
  }
  let pre: HTMLPreElement | undefined

  const errorIndices = createMemo(() => {
    const vl = visibleLines()
    const out: number[] = []
    for (let i = 0; i < vl.length; i++) if (parseLogLevel(vl[i].line) === 'error') out.push(i)
    return out
  })
  const [errorCursor, setErrorCursor] = createSignal(-1)
  function jumpToNextError() {
    const errs = errorIndices()
    if (errs.length === 0 || !pre) return
    const next = (errorCursor() + 1) % errs.length
    setErrorCursor(next)
    const el = pre.querySelectorAll('.log-line')[errs[next]] as HTMLElement | undefined
    if (!el) return
    setPinned(false) // or the next line scrolls back to the tail
    el.scrollIntoView({ block: 'center' })
    el.classList.remove('log-line-flash')
    void el.offsetWidth // restarts the flash on the same line
    el.classList.add('log-line-flash')
    el.addEventListener('animationend', () => el.classList.remove('log-line-flash'), { once: true })
  }

  // A Pod that is not Running cannot write logs yet, so an error is not a lost stream.
  const gentle = createMemo(() => !props.aggregated && !(props.status ?? '').startsWith('Running'))
  // jsdom has no scrollTo.
  const toBottom = () => {
    if (!pre) return
    pre.scrollTop = pre.scrollHeight
    lastTop = pre.scrollTop
  }
  // Only the user moves up and away from the tail: our own scrolls end at the bottom, and content that
  // shrinks leaves the view there. So any upward move stops the following.
  let lastTop = 0
  const onScroll = () => {
    if (!pre) return
    const gap = pre.scrollHeight - pre.scrollTop - pre.clientHeight
    const moved = pre.scrollTop - lastTop
    lastTop = pre.scrollTop
    if (gap > 1 && moved < 0) setPinned(false)
    else if (gap <= 1 || (gap < 40 && moved > 0)) {
      setPinned(true)
      setUnseenLines(0)
    }
  }

  createEffect(target, () => {
    setFilter('')
    setCaseSensitive(false)
    setHiddenGroups(new Set<string>())
    setErrorCursor(-1)
  })

  createEffect(() => [target(), container(), previous()] as const, ([{ ctx, namespace, kind, name }, c, prev]) => {
    const resume = createLogResume()
    setLines([])
    setError(false)
    setCompleted(false)
    setGone(false)
    setPinned(true)
    setUnseenLines(0)
    // Every setLines repaints the whole buffer, so commit in batches. A timer, unlike an animation frame,
    // still runs in a hidden tab.
    let pending: LogEntry[] = []
    let timer: ReturnType<typeof setTimeout> | undefined
    const commit = () => {
      clearTimeout(timer)
      const batch = pending
      if (batch.length === 0) return
      pending = []
      onScroll() // a scroll that the browser has not reported yet must not be undone
      setLines((prev) => [...prev, ...batch].slice(-LOG_BUFFER_CAPACITY))
      setUnseenLines((n) => Math.min(n + batch.length, 999))
    }
    const close = streamLogs(
      ctx,
      namespace,
      kind,
      name,
      { tailLines: 200, container: c || undefined, previous: prev },
      {
        log: (entry) => {
          setError(false)
          setGone(false) // a new resource with the same name resumed the stream
          if (!resume.accept(entry)) return
          if (pending.push(entry) === 1) timer = setTimeout(commit, COMMIT_INTERVAL_MS)
        },
        error: () => setError(true),
        // Commit first, because both notices depend on whether a line arrived.
        done: () => {
          commit()
          setCompleted(true)
        },
        gone: () => {
          commit()
          setGone(true)
        },
        open: () => {
          resume.opened()
          // The new tail can be empty, so do not wait for a line to clear the error.
          setError(false)
        },
      },
    )
    return () => {
      close()
      clearTimeout(timer)
    }
  })

  // The tail can be measured only once the new lines are in the DOM.
  createEffect(lines, () => {
    if (!untrack(pinned)) return
    toBottom()
    setUnseenLines(0)
  })

  // Opening the tab shows the newest line, even if the user had scrolled up before.
  createEffect(
    () => props.visible !== false,
    (visible) => {
      if (!visible) return
      setPinned(true)
      requestAnimationFrame(toBottom)
    },
  )

  return (
    <div class="logs">
      <div class="logs-header">
        <Show when={!props.aggregated && containerCount() > 1}>
          <select class="logs-container" aria-label="Container" value={container()} onChange={(e) => setContainer(e.currentTarget.value)}>
            {/* `selected` is on each option: a debug container that joins recreates the options, and the
                select would then fall back to the first one. */}
            <option value={ALL_CONTAINERS} selected={container() === ALL_CONTAINERS}>All containers</option>
            <Show
              when={(props.initContainers?.length ?? 0) > 0 || (props.ephemeralContainers?.length ?? 0) > 0}
              fallback={<For each={props.containers}>{(c) => <option value={c} selected={container() === c}>{c}</option>}</For>}
            >
              <Show when={(props.initContainers?.length ?? 0) > 0}>
                <optgroup label="Init containers">
                  <For each={props.initContainers}>{(c) => <option value={c} selected={container() === c}>{c}</option>}</For>
                </optgroup>
              </Show>
              <Show when={props.containers.length > 0}>
                <optgroup label="App containers">
                  <For each={props.containers}>{(c) => <option value={c} selected={container() === c}>{c}</option>}</For>
                </optgroup>
              </Show>
              <Show when={(props.ephemeralContainers?.length ?? 0) > 0}>
                <optgroup label="Ephemeral containers">
                  <For each={props.ephemeralContainers}>{(c) => <option value={c} selected={container() === c}>{c}</option>}</For>
                </optgroup>
              </Show>
            </Show>
          </select>
        </Show>
        <Show when={!props.aggregated && props.restarts > 0}>
          <button
            class={['logs-prev', { active: previous() }]}
            aria-pressed={`${previous()}`}
            onClick={() => setPrevious((p) => !p)}
            title="Logs from before the last restart"
          >
            previous
          </button>
        </Show>
        <button
          class={['logs-ts', { active: timestamps() }]}
          aria-pressed={`${timestamps()}`}
          onClick={() => setTimestamps((t) => !t)}
          title="Show timestamps"
        >
          timestamps
        </button>
        <button
          class={['logs-wrap', { active: wrap() }]}
          aria-pressed={`${wrap()}`}
          onClick={toggleWrap}
          title={wrap() ? 'Stop wrapping lines — scroll sideways instead' : 'Wrap long lines'}
        >
          wrap
        </button>
        <Show when={lines().length > 0 || filter()}>
          <input
            class="logs-filter"
            placeholder="filter…"
            aria-label="Filter log lines"
            value={filter()}
            onInput={(e) => setFilter(e.currentTarget.value)}
            onKeyDown={(e) => {
              if (e.key === 'Escape') {
                if (filter()) setFilter('')
                else (e.currentTarget as HTMLInputElement).blur()
              }
            }}
          />
          <button
            class={['logs-case', { active: caseSensitive() }]}
            aria-pressed={`${caseSensitive()}`}
            onClick={() => setCaseSensitive((c) => !c)}
            aria-label="Match case"
            title="Match case"
          >
            Aa
          </button>
        </Show>
        <Show when={lines().length > 0}>
          <span class="logs-levels" role="group" aria-label="Filter by level">
            <For each={LEVEL_ORDER}>
              {(lvl) => (
                <button
                  class={[`logs-level log-level-${lvl}`, { off: hiddenLevels().has(lvl) }]}
                  aria-pressed={`${!hiddenLevels().has(lvl)}`}
                  onClick={() => toggleLevel(lvl)}
                  title={hiddenLevels().has(lvl) ? `Show ${lvl} lines` : `Hide ${lvl} lines`}
                >
                  {LEVEL_LABEL[lvl]}
                </button>
              )}
            </For>
          </span>
        </Show>
        <span class="logs-right">
          <Show when={errorIndices().length > 0}>
            <button
              class="logs-errjump"
              title={`Jump to next error of ${errorIndices().length}`}
              aria-label={`Jump to next error of ${errorIndices().length}`}
              onClick={jumpToNextError}
            >
              ↧ {errorIndices().length} err
            </button>
          </Show>
          <Show when={filtering()}>
            <span
              class={['logs-count', { none: visibleLines().length === 0 }]}
              title={`${visibleLines().length} of ${lines().length} lines shown — the rest are hidden by filters`}
            >
              {visibleLines().length}/{lines().length}
            </span>
          </Show>
          <Show when={error()}>
            <span class={['logs-error', { notice: gentle() }]}>
              {gentle() ? 'no logs yet' : 'stream interrupted'}
            </span>
          </Show>
          <Show when={visibleLines().length > 0}>
            <CopyButton
              text={() =>
                visibleLines()
                  .map((l) => {
                    const ts = timestamps() && l.time ? `${l.time} ` : ''
                    const src = grouped() ? `${groupKey(l)} | ` : ''
                    return `${src}${ts}${l.line}`
                  })
                  .join('\n')
              }
              title={filtering() ? `Copy ${visibleLines().length} filtered line${visibleLines().length === 1 ? '' : 's'}` : 'Copy logs'}
            />
          </Show>
        </span>
      </div>
      <Show when={presentGroups().length > 1}>
        <div class="logs-pods" role="group" aria-label={`Filter by ${groupNoun()}`}>
          <For each={presentGroups()}>
            {(key) => (
              <button
                class={['logs-pod-chip', { off: hiddenGroups().has(key) }]}
                aria-pressed={`${!hiddenGroups().has(key)}`}
                title={`${key}\n${hiddenGroups().has(key) ? 'click to show' : 'click to hide'} · shift-click to show only this ${groupNoun()}`}
                onClick={(e) => (e.shiftKey ? soloGroup(key) : toggleGroup(key))}
              >
                <span class="logs-pod-dot" style={{ background: labelColor(key) }} />
                {middleTruncate(key, 22)}
              </button>
            )}
          </For>
        </div>
      </Show>
      <pre ref={pre} class={['logs-body', { 'no-wrap': !wrap() }]} onScroll={onScroll} tabindex="0">
        <For each={visibleLines()}>
          {(l) => {
            const structured = hasAnsi(l.line) ? null : parseJsonLog(l.line) ?? parseLogfmtLog(l.line)
            return (
            <div
              class="log-line"
              // Alt, because Shift+click selects a range of text.
              title="Alt-click to copy this line"
              onClick={(e) => {
                if (!e.altKey) return
                const el = e.currentTarget as HTMLElement
                const ts = timestamps() && l.time ? `${l.time} ` : ''
                const src = grouped() ? `${groupKey(l)} | ` : ''
                // navigator.clipboard is undefined on plain HTTP, so keep the whole chain optional.
                navigator.clipboard
                  ?.writeText(`${src}${ts}${l.line}`)
                  ?.then(() => {
                    el.classList.add('copied')
                    setTimeout(() => el.classList.remove('copied'), 700)
                  })
                  ?.catch(() => {})
              }}
            >
              <Show when={parseLogLevel(l.line)}>
                {(lvl) => <span class={`log-level log-level-${lvl()}`}>{LEVEL_LABEL[lvl()]}</span>}
              </Show>
              <Show when={grouped()}>
                <span class="log-pod" style={{ color: labelColor(groupKey(l)) }} title={groupKey(l)}>
                  {middleTruncate(groupKey(l), 20)}
                </span>
              </Show>
              <Show when={timestamps() && l.time}>
                <span class="log-time" title={l.time}>{formatLogTime(l.time!)}</span>
              </Show>
              <Show
                when={structured}
                fallback={
                  <Show
                    when={hasAnsi(l.line)}
                    fallback={<Highlighted text={l.line} />}
                  >
                    <For each={parseAnsi(l.line)}>
                      {(seg) => (
                        <span style={ansiStyleToCss(seg.style)}>
                          <Highlighted text={seg.text} />
                        </span>
                      )}
                    </For>
                  </Show>
                }
              >
                {(j) => (
                  <>
                    <span class="log-msg">
                      <Highlighted text={j().message} />
                    </span>
                    <Show when={j().extras}>
                      <span class="log-json-extra">
                        {' '}
                        <Highlighted text={j().extras} />
                      </span>
                    </Show>
                  </>
                )}
              </Show>
            </div>
            )
          }}
        </For>
        {gone() && visibleLines().length > 0 && (
          <div class="logs-waiting">— log stream ended: the resource was deleted —</div>
        )}
        {visibleLines().length === 0 && !error() && (
          <div class="logs-waiting">
            <Show
              when={lines().length > 0}
              fallback={
                completed()
                  ? 'no previous logs for this container'
                  : gone()
                    ? 'log stream ended — the resource was deleted'
                    : finishedRun()
                      ? 'this run already finished — no log output remains (its pods may have been cleaned up)'
                      : props.neverRan
                        ? 'this has not run yet — logs will appear after its first scheduled run'
                        : 'waiting for log output…'
              }
            >
              {/* A saved level filter can hide all lines of a new Pod, so say how many are hidden. */}
              all {lines().length} line{lines().length === 1 ? '' : 's'} hidden by the active filters
              <button class="logs-clear-filters" onClick={clearLogFilters}>show all</button>
            </Show>
          </div>
        )}
      </pre>
      <Show when={!pinned()}>
        <button
          class="logs-jump"
          onClick={() => {
            toBottom()
            setPinned(true)
            setUnseenLines(0)
          }}
        >
          ↓ Latest
          <Show when={unseenLines() > 0}>
            <span class="logs-jump-count">{unseenLines() >= 999 ? '999+' : unseenLines()}</span>
          </Show>
        </button>
      </Show>
    </div>
  )
}

const COMMIT_INTERVAL_MS = 100

const LEVEL_LABEL: Record<LogLevel, string> = { error: 'ERR', warn: 'WRN', info: 'INF', debug: 'DBG' }
const LEVEL_ORDER: LogLevel[] = ['error', 'warn', 'info', 'debug']
// The server's value for all containers of a Pod.
const ALL_CONTAINERS = '__all__'

function labelColor(key: string): string {
  let h = 0
  for (let i = 0; i < key.length; i++) h = (h * 31 + key.charCodeAt(i)) % 360
  return `hsl(${h}, 70%, 70%)`
}
