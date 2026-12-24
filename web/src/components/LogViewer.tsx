import { createMemo, createSignal, onCleanup, createEffect, For, on, Show } from 'solid-js'
import { streamLogs, type LogEntry } from '../api'
import { ansiStyleToCss, hasAnsi, parseAnsi } from '../ansi'
import { readRawPref, writePref } from '../prefs'
import { defaultLogContainer, filterLogLines, formatLogTime, parseJsonLog, parseLogfmtLog, parseLogLevel, splitByMatch, type LogLevel } from '../logs'
import { middleTruncate } from '../names'
import { createLogResume, LOG_BUFFER_CAPACITY } from '../logResume'
import CopyButton from './CopyButton'

interface Props {
  // ctx names the kubeconfig context whose API server backs this stream.
  ctx: string
  namespace: string
  kind: string
  name: string
  // aggregated logs span several descendant pods, so each line is labelled with its source pod.
  aggregated: boolean
  // app container names for a single pod; the picker appears when there's >1 container to choose
  // across all three groups (app + init + ephemeral).
  containers: string[]
  // init container names — selectable in the picker too, so a failed init container's logs (why a pod
  // is stuck in Init) are reachable, not just the app containers'.
  initContainers?: string[]
  ephemeralContainers?: string[]
  // restart total for a single pod; >0 offers the "previous" (crashed container) logs.
  restarts: number
  // single pod's status, to tell "container not started yet" from a real stream drop.
  status?: string
  // A scheduled resource (CronJob/CronWorkflow) that has never fired: there are no logs to wait
  // for until its first run, so the empty state says that instead of "waiting…" forever.
  neverRan?: boolean
  // True while the parent panel is on-screen. The viewer stays mounted across tab switches so the
  // stream survives; flipping this back to true asks the viewer to snap to the tail (so coming
  // back to Logs from Manifest lands on the newest line, not a stale scroll position).
  visible?: boolean
}

// LogViewer tails a resource's logs over SSE, auto-scrolling to the newest line. For workloads the
// server merges all descendant pods into one stream; the pod label disambiguates the lines.
export default function LogViewer(props: Props) {
  const [lines, setLines] = createSignal<LogEntry[]>([])
  const [error, setError] = createSignal(false)
  // The one-shot `previous` dump signals `done` when it has finished; a finished dump with no lines
  // means the crashed container wrote nothing, so the empty state must read "no previous logs", not an
  // indefinite "waiting…". The live follow stream never completes, so this stays false there.
  const [completed, setCompleted] = createSignal(false)
  // The tailed resource was deleted server-side: the follow stream will produce nothing more, so
  // "waiting for log output…" would be a lie. Cleared if a same-name re-create resumes the stream.
  const [gone, setGone] = createSignal(false)
  // A terminally-finished run (Succeeded Workflow, Complete Job, Succeeded/Failed Pod) whose stream
  // stays empty will stay empty forever — its pods either printed nothing or were already cleaned up
  // (Argo GC, TTL). "waiting for log output…" would have the operator waiting on logs that can never
  // arrive (cost a confused round live on a day-old Succeeded Workflow). Exact statuses only: an
  // evicted pod's status carries kubelet's free-text message, which a substring match could trip on.
  const finishedRun = () => ['Succeeded', 'Failed', 'Complete', 'Error'].includes(props.status ?? '')
  // Follow the tail only while the viewport is at the bottom; once the user scrolls up to read
  // history, new lines stop yanking them down (a "Latest" button jumps back).
  const [pinned, setPinned] = createSignal(true)
  // Count of new lines arrived while the operator was scrolled up — surfaced in the "Latest"
  // button so they know how much they're missing without scrolling to check.
  const [unseenLines, setUnseenLines] = createSignal(0)
  const containerCount = () => props.containers.length + (props.initContainers?.length ?? 0) + (props.ephemeralContainers?.length ?? 0)
  // Selected container for a single pod. Defaults to ALL_CONTAINERS when the pod has more than one
  // container in total, counting init, app, and ephemeral ones — a single container hides the cross-talk
  // that explains most multi-container failures (an app erroring because its sidecar/proxy isn't up yet).
  // EXCEPT an Argo Workflows step pod (a `main` container behind a `wait` executor sidecar): there the
  // sidecars are pure executor noise that drowns the step's real output, so defer to defaultLogContainer
  // — which prefers `main` — exactly as the single-stream default does. (Same reason the merged view
  // isn't the default for those: triaging a failed workflow step wants `main`, not "no artifact
  // sidecars to kill".)
  const initialContainer = () =>
    !props.aggregated && containerCount() > 1 && !props.containers.includes('main')
      ? ALL_CONTAINERS
      : defaultLogContainer(props.containers)
  const [container, setContainer] = createSignal(initialContainer())
  // The merged all-container view (single pod) — labels each line by container and timestamp-orders
  // them, since the per-container tail dumps otherwise arrive grouped, not interleaved.
  const combined = createMemo(() => container() === ALL_CONTAINERS)
  // A "grouped" stream carries per-line source labels: by pod for an aggregated workload, by container
  // for a single pod's merged view. groupKey picks the right source for filtering/coloring/labeling.
  const grouped = createMemo(() => props.aggregated || combined())
  const groupKey = (l: LogEntry) => (combined() ? l.container ?? '' : l.pod)
  const groupNoun = () => (combined() ? 'container' : 'pod')
  // Show the previous (crashed) container's logs — where a CrashLoopBackOff reason lives.
  const [previous, setPrevious] = createSignal(false)
  // Client-side line filter ("grep"): hide lines not containing this substring.
  const [filter, setFilter] = createSignal('')
  // Case-sensitive matching for the filter (off by default — most triage is case-insensitive, but
  // an exact match disambiguates e.g. "ERROR" the level from "error" in prose).
  const [caseSensitive, setCaseSensitive] = createSignal(false)
  // One filter-highlight pass shared by every render path (plain / ANSI segment / JSON message /
  // JSON extras): split the text on the active filter and wrap each hit in <mark>. Closes over the
  // filter signals so call sites pass only the text.
  const Highlighted = (p: { text: string }) => (
    <For each={splitByMatch(p.text, filter(), caseSensitive())}>
      {(s) => (s.match ? <mark class="log-match">{s.text}</mark> : <>{s.text}</>)}
    </For>
  )
  // Show each line's emission time, dimmed. Display only: every stream already carries the stamps.
  const [timestamps, setTimestamps] = createSignal(false)
  // Combined mode interleaves several containers' streams BY TIME, so the timestamp is what makes the
  // resulting order legible — without it the merge reads as an arbitrarily shuffled blob (dogfooded on a
  // 3-container pod: init/wait/main lines jumbled with no anchor explaining the order). So default the
  // column ON when entering combined mode, honestly reflected in the toggle and still overridable — the
  // user asked for "combined log of all containers sorted by timestamps", and the sort is invisible
  // without the stamps. Only fires on the transition INTO combined, so a deliberate toggle-off sticks.
  createEffect(on(combined, (c) => { if (c) setTimestamps(true) }))
  // Soft-wrap long lines (default) vs. single-line-per-entry with horizontal scroll. Operators reading
  // structured/columnar logs (or stack traces) often want no-wrap so column alignment survives and one
  // 4 KB line can't push everything else off-screen. Persisted (a display habit, unlike the per-pod
  // filter) so it sticks across selections and reloads, matching the sidebar-collapsed preference.
  const [wrap, setWrap] = createSignal(readRawPref('kd:logsWrap') !== '0')
  const toggleWrap = () =>
    setWrap((w) => {
      writePref('kd:logsWrap', w ? '0' : '1')
      return !w
    })
  // Per-level filtering: the set of levels to HIDE. The badge classifier (parseLogLevel)
  // already labels each line; this reuses it as a filter so an operator can drop INFO/DEBUG noise and
  // scan errors without crafting a regex. Persisted like wrap — a content-agnostic triage habit that
  // should outlive a single pod selection — and kept visible as dimmed chips so the state never hides.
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
  // Per-source filtering for grouped streams: an aggregated workload
  // interleaves lines from every descendant pod, and a single pod's merged view interleaves every
  // container — so isolating one noisy source meant typing its name into the filter. hiddenGroups is
  // the set of source keys (pod, or container in combined mode) to suppress. NOT persisted — names are
  // specific to the current rollout/pod and churn, so it resets when the resource changes (see the
  // reset effect below).
  const [hiddenGroups, setHiddenGroups] = createSignal<Set<string>>(new Set<string>())
  // Sources seen in the current buffer, sorted for a stable chip order. Only computed for a grouped
  // stream; an ungrouped single-container view has nothing to toggle.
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
  // Shift-click solos a source (show only it); shift-clicking the already-soloed one clears the filter.
  // Mirrors the topology kind-chip solo so the gesture is consistent across the app.
  const soloGroup = (key: string) =>
    setHiddenGroups((prev) => {
      const others = presentGroups().filter((p) => p !== key)
      const alreadySolo = prev.size === others.length && others.every((p) => prev.has(p))
      return alreadySolo ? new Set<string>() : new Set(others)
    })
  const visibleLines = createMemo(() => {
    const hg = hiddenGroups()
    let base = hg.size ? lines().filter((l) => !hg.has(groupKey(l))) : lines()
    // Grouped streams need emission-time order because each source's historical tail dump arrives as
    // a batch, while followed lines already interleave live.
    // RFC3339Nano sorts correctly as a string; a copy keeps the source buffer in arrival order.
    if (grouped()) base = [...base].sort((a, b) => (a.time ?? '').localeCompare(b.time ?? ''))
    return filterLogLines(base, filter(), caseSensitive(), hiddenLevels())
  })
  // Any filter is active — text grep, a dimmed level chip, or a hidden source. Drives the "shown/total"
  // count and the copy-button's "filtered" wording: all kinds subset the buffer identically, so the
  // operator deserves the same "you're seeing X of Y" feedback for each.
  const filtering = createMemo(() => !!filter() || hiddenLevels().size > 0 || hiddenGroups().size > 0)
  // Reset every log filter at once — the recovery action when the active filters (often a level filter
  // PERSISTED from a previous pod via kd:logsHideLevels) have hidden the entire buffer, so a new pod's
  // output reads as empty. Clears the persisted level pref too; hidden-pods is per-resource so it just
  // resets in memory. Mirrors the topology empty-state's "clear all filters" affordance (Repetition).
  const clearLogFilters = () => {
    setFilter('')
    setCaseSensitive(false)
    setHiddenLevels(new Set<LogLevel>())
    writePref('kd:logsHideLevels', '')
    setHiddenGroups(new Set<string>())
  }
  let pre: HTMLPreElement | undefined

  // Jump-to-error: error-level lines are the triage target, but finding the first one
  // in a 2000-line buffer of INFO chatter means scrolling forever. errorIndices are the positions of
  // error lines in the visible set; the button steps through them, wrapping. The badge
  // classifier already runs per visible line for the inline badge, so this is reusing that signal.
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
    setPinned(false) // stop following the tail or the jump-up is yanked straight back to the bottom
    el.scrollIntoView({ block: 'center' })
    el.classList.remove('log-line-flash')
    void el.offsetWidth // restart the flash if we land on the same line twice
    el.classList.add('log-line-flash')
    el.addEventListener('animationend', () => el.classList.remove('log-line-flash'), { once: true })
  }

  // A single pod that isn't Running can't produce logs yet, so an error there is "no logs" not a drop.
  const gentle = createMemo(() => !props.aggregated && !(props.status ?? '').startsWith('Running'))
  // Direct scrollTop assignment instead of scrollTo({ ... }) — jsdom doesn't implement scrollTo
  // on HTMLElement (the test env throws), and there's no behaviorial difference here.
  const toBottom = () => {
    if (!pre) return
    pre.scrollTop = pre.scrollHeight
    lastTop = pre.scrollTop
  }
  // Only the user moves up and away from the tail: our own scrolls end at the bottom, and content that
  // shrinks leaves the view there. So any upward move stops the following, however small it is.
  let lastTop = 0
  const onScroll = () => {
    if (!pre) return
    const gap = pre.scrollHeight - pre.scrollTop - pre.clientHeight
    const moved = pre.scrollTop - lastTop
    lastTop = pre.scrollTop
    if (gap > 1 && moved < 0) setPinned(false)
    else if (gap <= 1 || (gap < 40 && moved > 0)) {
      setPinned(true)
      setUnseenLines(0) // back at tail → clear the backlog badge
    }
  }

  // Reset container + previous toggle whenever the target pod changes. A cluster-wide view can move
  // between same-named pods in different namespaces, so the name alone does not identify it.
  createEffect(
    on(
      [() => props.ctx, () => props.namespace, () => props.kind, () => props.name],
      () => {
        setContainer(initialContainer())
        setPrevious(false)
        setFilter('')
        setCaseSensitive(false)
        setHiddenGroups(new Set<string>())
        setErrorCursor(-1)
      },
    ),
  )

  createEffect(() => {
    // Re-subscribe whenever the target context, resource, container, or previous toggle changes.
    const ctx = props.ctx
    const ns = props.namespace
    const kind = props.kind
    const name = props.name
    const c = container()
    const prev = previous()
    const resume = createLogResume()
    setLines([])
    setError(false)
    setCompleted(false)
    setGone(false)
    setPinned(true)
    setUnseenLines(0)
    // Every setLines reconciles and repaints the whole buffer, so a busy stream commits in batches. A
    // timer, unlike an animation frame, still runs in a hidden tab.
    let pending: LogEntry[] = []
    let timer: ReturnType<typeof setTimeout> | undefined
    const flush = () => {
      clearTimeout(timer)
      const batch = pending
      if (batch.length === 0) return
      pending = []
      onScroll() // a move the browser has not reported yet must not be snapped away
      setLines((prev) => [...prev, ...batch].slice(-LOG_BUFFER_CAPACITY))
      if (pinned()) toBottom()
      // While scrolled up, count incoming lines so the Latest button can advertise the backlog.
      else setUnseenLines((n) => Math.min(n + batch.length, 999))
    }
    const close = streamLogs(
      ctx,
      ns,
      kind,
      name,
      { tailLines: 200, container: c || undefined, previous: prev },
      {
        log: (entry) => {
          setError(false) // a line arriving means the stream recovered
          setGone(false) // a same-name re-create resumed streaming — the notice is stale
          if (!resume.accept(entry)) return
          if (pending.push(entry) === 1) timer = setTimeout(flush, COMMIT_INTERVAL_MS)
        },
        error: () => setError(true),
        // Flush first: both notices read differently when no line has arrived.
        done: () => {
          flush()
          setCompleted(true)
        },
        gone: () => {
          flush()
          setGone(true)
        },
        open: () => {
          resume.opened()
          // An open proves recovery even when the re-sent tail is empty.
          setError(false)
        },
      },
    )
    onCleanup(() => {
      close()
      clearTimeout(timer)
    })
  })

  // Coming back to the Logs tab after viewing Manifest/Events should land on the newest line —
  // even if the user had previously scrolled up, opening the tab is a "show me what's happening
  // now" signal. Re-pin and snap on each visibility transition into true.
  createEffect(
    on(
      () => props.visible !== false,
      (visible) => {
        if (visible) {
          setPinned(true)
          requestAnimationFrame(toBottom)
        }
      },
    ),
  )

  return (
    <div class="logs">
      <div class="logs-header">
        {/* No "Logs" caption: the active tab directly above already names the panel — the header
            spends its one row on controls. */}
        {/* Init or ephemeral containers split the options into optgroups labelled like the drawer's container
            cards, so the operator can tell which is which; app containers alone stay a flat list. */}
        <Show when={!props.aggregated && containerCount() > 1}>
          <select class="logs-container" aria-label="Container" value={container()} onChange={(e) => setContainer(e.currentTarget.value)}>
            {/* Every option sets `selected` as well as the select's `value`: a debug container joining swaps the
                flat list for optgroups, and recreated options would otherwise fall back to the first one. */}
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
            class="logs-prev"
            classList={{ active: previous() }}
            aria-pressed={previous()}
            onClick={() => setPrevious((p) => !p)}
            title="Logs from before the last restart"
          >
            previous
          </button>
        </Show>
        <button
          class="logs-ts"
          classList={{ active: timestamps() }}
          aria-pressed={timestamps()}
          onClick={() => setTimestamps((t) => !t)}
          title="Show timestamps"
        >
          timestamps
        </button>
        <button
          class="logs-wrap"
          classList={{ active: wrap() }}
          aria-pressed={wrap()}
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
                // Two-stage Esc: clear first, then blur (matches sidebar/topology).
                if (filter()) setFilter('')
                else (e.currentTarget as HTMLInputElement).blur()
              }
            }}
          />
          {/* Case-sensitivity toggle for the filter, styled like the previous/timestamps chips. */}
          <button
            class="logs-case"
            classList={{ active: caseSensitive() }}
            aria-pressed={caseSensitive()}
            onClick={() => setCaseSensitive((c) => !c)}
            // The visible "Aa" glyph is its only accessible name otherwise — cryptic to a screen
            // reader (the sibling chips spell out "previous"/"timestamps"/"wrap"); title isn't a
            // reliable name source. Give it a worded label so it announces "Match case, toggle button".
            aria-label="Match case"
            title="Match case"
          >
            Aa
          </button>
        </Show>
        {/* Per-level filter chips: one per recognized severity, colored to match the inline
            badges. A lit chip shows that level; clicking dims it and hides those lines. Lines with no
            detected level always stay (see filterLogLines), so this trims labeled noise, not context. */}
        <Show when={lines().length > 0}>
          <span class="logs-levels" role="group" aria-label="Filter by level">
            <For each={LEVEL_ORDER}>
              {(lvl) => (
                <button
                  class={`logs-level log-level-${lvl}`}
                  classList={{ off: hiddenLevels().has(lvl) }}
                  aria-pressed={!hiddenLevels().has(lvl)}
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
          {/* Jump-to-error: only present when the visible buffer holds error lines.
              Clicking steps to the next one, wrapping — fast triage past INFO chatter. */}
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
              class="logs-count"
              classList={{ none: visibleLines().length === 0 }}
              title={`${visibleLines().length} of ${lines().length} lines shown — the rest are hidden by filters`}
            >
              {visibleLines().length}/{lines().length}
            </span>
          </Show>
          <Show when={error()}>
            <span class="logs-error" classList={{ notice: gentle() }}>
              {gentle() ? 'no logs yet' : 'stream interrupted'}
            </span>
          </Show>
          <Show when={visibleLines().length > 0}>
            {/* Grouped views mix lines from several sources (pods in a workload, containers in a merged
                pod); copying without the source prefix would lose attribution. Prepend "<source> | " so
                the paste matches what the on-screen chip/label shows. Time is included only when the
                (visible) timestamp column is on, so the copy mirrors the screen. */}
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
              // Copy acts on the filtered view, so say so when ANY filter is active (text, level, or
              // source) — otherwise the static "Copy logs" hides that you're copying a subset, not the
              // whole buffer. Substring, level, and source filters use the same label.
              title={filtering() ? `Copy ${visibleLines().length} filtered line${visibleLines().length === 1 ? '' : 's'}` : 'Copy logs'}
            />
          </Show>
        </span>
      </div>
      {/* Per-source toggles for grouped streams: one chip per source
          present (pod for a workload, container for a merged pod), colored to match that source's inline
          label so the connection is obvious. Click hides/shows it; shift-click solos it. Only shown
          when more than one source is interleaved. */}
      <Show when={presentGroups().length > 1}>
        <div class="logs-pods" role="group" aria-label={`Filter by ${groupNoun()}`}>
          <For each={presentGroups()}>
            {(key) => (
              <button
                class="logs-pod-chip"
                classList={{ off: hiddenGroups().has(key) }}
                aria-pressed={!hiddenGroups().has(key)}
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
      <pre ref={pre} class="logs-body" classList={{ 'no-wrap': !wrap() }} onScroll={onScroll} tabindex="0">
        <For each={visibleLines()}>
          {(l) => {
            // A structured line — JSON ({…}) or logfmt (key=value) — renders message-first instead of
            // as a raw blob, so time=/level= metadata doesn't bury the message. Skip the parse for ANSI
            // lines (they carry their own colouring and are rarely structured).
            const structured = hasAnsi(l.line) ? null : parseJsonLog(l.line) ?? parseLogfmtLog(l.line)
            return (
            <div
              class="log-line"
              // Alt/Option-click copies just this line (with its source/timestamp prefix, matching the
              // bulk copy) — the fastest way to share one error line into a chat or ticket. Alt
              // rather than Shift so it doesn't fight Shift+click range text-selection.
              title="Alt-click to copy this line"
              onClick={(e) => {
                if (!e.altKey) return
                const el = e.currentTarget as HTMLElement
                const ts = timestamps() && l.time ? `${l.time} ` : ''
                const src = grouped() ? `${groupKey(l)} | ` : ''
                // Optional-chain the whole chain: in a non-secure context `navigator.clipboard` is
                // undefined, so `?.writeText(…)` is undefined and a bare `.then` would throw a
                // TypeError synchronously (the `.catch` can't catch a sync throw).
                navigator.clipboard
                  ?.writeText(`${src}${ts}${l.line}`)
                  ?.then(() => {
                    el.classList.add('copied')
                    setTimeout(() => el.classList.remove('copied'), 700)
                  })
                  ?.catch(() => {})
              }}
            >
              {/* Colored severity badge for error-first scanning. Only shown when a
                  level is confidently detected; plain lines stay badge-free. */}
              <Show when={parseLogLevel(l.line)}>
                {(lvl) => <span class={`log-level log-level-${lvl()}`}>{LEVEL_LABEL[lvl()]}</span>}
              </Show>
              <Show when={grouped()}>
                <span class="log-pod" style={{ color: labelColor(groupKey(l)) }} title={groupKey(l)}>
                  {middleTruncate(groupKey(l), 20)}
                </span>
              </Show>
              {/* Time column shows when timestamps are on — toggled by the operator, or defaulted on in
                  combined mode (the merge is time-ordered, so the stamp is what makes the order legible). */}
              <Show when={timestamps() && l.time}>
                {/* Compact HH:MM:SS.mmm display; full RFC3339 stamp on hover. */}
                <span class="log-time" title={l.time}>{formatLogTime(l.time!)}</span>
              </Show>
              {/* A structured line (JSON or logfmt) leads with its `message` (bright) and trails the
                  remaining fields dimmed — the operator reads the message without scanning past time/level
                  noise,
                  and with no-wrap the message sits at the visible left while the extras scroll off.
                  Nothing is lost: the raw line still backs copy/grep, and `extras` keeps every field the
                  badge/time column don't already show. Highlighting runs on the displayed text so a
                  filter still marks hits in either part. */}
              <Show
                when={structured}
                fallback={
                  // Plain lines (the common case) skip the ANSI parser to keep allocations down — ANSI
                  // segmentation only kicks in for lines that actually contain a CSI escape. Both
                  // branches chunk each segment via splitByMatch so a typed filter highlights the
                  // matched substring inline, making the hit's position obvious.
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
          // The tailed resource died with lines already on screen (often a final kubelet notice):
          // mark the end of the stream where the eye is — at the tail — instead of relying on the
          // empty-state text that only renders when nothing arrived.
          <div class="logs-waiting">— log stream ended: the resource was deleted —</div>
        )}
        {visibleLines().length === 0 && !error() && (
          // Distinguish "logs exist but every line is hidden by a filter" from "no logs yet". The
          // old check looked only at the text filter, so toggling off all level chips (or all pod
          // chips) left 25 streaming lines reading "waiting for log output…" — falsely implying the
          // pod was silent. Keying on the raw buffer covers every filter (level, pod, text).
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
              {/* Name the count so a PERSISTED level filter that hides a fresh pod's whole output reads
                  as "30 lines are here, hidden" not "this pod is silent", and offer a one-click reset
                  (the topology empty-state has the same affordance). */}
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

// Compact, fixed-width labels for the per-line severity badge so the colored column stays aligned.
const LEVEL_LABEL: Record<LogLevel, string> = { error: 'ERR', warn: 'WRN', info: 'INF', debug: 'DBG' }
// Severity order (most→least urgent) for the per-level filter chips, so the chip row reads ERR→DBG.
const LEVEL_ORDER: LogLevel[] = ['error', 'warn', 'info', 'debug']
// ALL_CONTAINERS selects a single pod's logs merged across all its containers, mirroring the server's
// allContainers value.
const ALL_CONTAINERS = '__all__'

// labelColor maps a source name (pod, in an aggregated workload stream; container, in a single pod's
// all-container view) to a stable hue so interleaved lines are easy to tell apart at a glance — the
// same source is always the same color.
function labelColor(key: string): string {
  let h = 0
  for (let i = 0; i < key.length; i++) h = (h * 31 + key.charCodeAt(i)) % 360
  return `hsl(${h}, 70%, 70%)`
}
