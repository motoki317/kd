import { createEffect, createMemo, createSignal, untrack, type Accessor, type Setter } from 'solid-js'
import { ApiError, fetchContexts, fetchKinds, streamNamespaces, type ContextsResponse, type NamespaceInfo } from './api'
import { createLiveHealth } from './liveHealth'
import { setServerShortNames } from './names'
import { decideNamespacePick, namespaceLabel, nextTroubled } from './ns'

export type ConnState = 'connecting' | 'live' | 'stale' | 'offline'

// Results land in plain signals, not an async memo: a pending memo would hold the whole context
// switch on screen until the fetch answers. Returns the effect cleanup that drops a superseded
// answer.
function settle<T>(request: Promise<T>, done: (value: T) => void, failed: (err: unknown) => void) {
  let current = true
  request.then(
    (value) => current && done(value),
    (err) => current && failed(err),
  )
  return () => {
    current = false
  }
}

export function createClusterSession(deps: {
  ctx: Accessor<string | null>
  setCtx: Setter<string | null>
  namespace: Accessor<string | null>
  setNamespace: Setter<string | null>
}) {
  const { ctx, setCtx, namespace, setNamespace } = deps
  // The set of contexts is fixed at server start, but a context's status and error appear only
  // after its first use, so a stream error refetches the list.
  const [contextsInfo, setContextsInfo] = createSignal<ContextsResponse | null>(null)
  const [contextsError, setContextsError] = createSignal<unknown>()
  const [contextsTick, setContextsTick] = createSignal(0)
  const refetchContexts = () => setContextsTick((n) => n + 1)
  createEffect(contextsTick, () =>
    settle(
      fetchContexts(),
      (info) => {
        setContextsInfo(info)
        setContextsError(undefined)
      },
      // A failed refetch keeps the last answer: losing it would hide the switcher over a short
      // outage.
      (err) => setContextsError(() => err),
    ),
  )
  // A 401/403 means that the auth proxy sent no identity or policy denies it. "Can't reach the
  // server" would be a wrong diagnosis.
  const authFailed = createMemo(() => {
    const err = contextsError()
    return err instanceof ApiError && (err.status === 401 || err.status === 403)
  })

  createEffect(
    () => {
      const info = contextsInfo()
      const known = !info || info.contexts.some((c) => c.name === ctx())
      return known ? null : info.default
    },
    (fallback) => {
      if (fallback !== null) setCtx(fallback)
    },
  )

  const [nsData, setNsData] = createSignal<{ forCtx: string; list: NamespaceInfo[] } | null>(null)
  const [nsReceived, setNsReceived] = createSignal(false)
  const [nsErrored, setNsErrored] = createSignal(false)
  const [nsReconnect, setNsReconnect] = createSignal(0)
  const refetchNamespaces = () => setNsReconnect((n) => n + 1)
  createEffect(() => [ctx(), nsReconnect()] as const, ([c]) => {
    if (!c) return // Until then the URL would be /contexts/null/.
    // Never show another cluster's namespaces during a switch. A reconnect to the same context
    // keeps the list, which is stale at worst.
    if (untrack(nsData)?.forCtx !== c) {
      setNsData(null)
      setNsReceived(false)
    }
    setNsErrored(false)
    return streamNamespaces(c, {
      namespaces: (list) => {
        setNsData({ forCtx: c, list })
        setNsReceived(true)
        setNsErrored(false)
      },
      error: () => setNsErrored(true),
    })
  })
  const namespaceList = createMemo<NamespaceInfo[]>(() => {
    const v = nsData()
    return v && v.forCtx === ctx() ? v.list : []
  })
  // Counts the accepted pushes, so that a live summary overrides the list only until the next push.
  // See mergeNamespaceHealth.
  const [pollGen, setPollGen] = createSignal(0)
  createEffect(nsData, (v) => {
    if (v && v.forCtx === untrack(ctx)) setPollGen((g) => g + 1)
  })
  const namespacesError = () => nsErrored()
  const namespacesLoading = () => !nsReceived() && !nsErrored()
  const { mergedNamespaces, recordSummary } = createLiveHealth({ ctx, namespaceList, pollGen })
  // Fetched per context because CRDs, and so short names, differ per cluster.
  createEffect(ctx, (c) => {
    if (c) return settle(fetchKinds(c), setServerShortNames, () => setServerShortNames({}))
  })
  // "connecting" is separate from "offline" so that a normal first load does not flash an alarm.
  const [connState, setConnState] = createSignal<ConnState>('connecting')
  const connected = () => connState() === 'live' || connState() === 'stale'
  // Without a namespace the graph stream never opens, so nothing else would leave 'connecting'.
  // Once the graph stream is live it owns connState, and a short drop of this stream must not show
  // "offline".
  createEffect(nsErrored, (errored) => {
    if (!errored || untrack(connState) !== 'connecting') return
    refetchContexts()
    setConnState('offline')
  })
  // The cluster answered, but policy lets this account see no namespace. Without this state the
  // canvas says "connecting…" forever.
  const noNamespaces = createMemo(() => nsReceived() && !nsErrored() && namespaceList().length === 0)
  // Gated on bootstrap like the effect above: patches never restore 'live', so a late failure would
  // stick.
  createEffect(() => contextsError() && !authFailed(), (failed) => {
    if (failed && untrack(connState) === 'connecting') setConnState('offline')
  })

  // Bumped when kd, not the operator, picks the namespace, so the sidebar can flash the new row.
  const [nsFlash, setNsFlash] = createSignal(0)

  // Starts from the current namespace, so repeated clicks visit every troubled one.
  const jumpToTrouble = (): boolean => {
    // The trouble badge counts the merged list, so the jump must read it too.
    const next = nextTroubled(mergedNamespaces(), namespace())
    if (next) {
      setNamespace(next.name)
      setNsFlash((t) => t + 1)
      return true
    }
    return false
  }

  // A shared link to a denied or deleted namespace lands elsewhere, so say why.
  const [nsNotice, setNsNotice] = createSignal<string | null>(null)
  let nsNoticeTimer: ReturnType<typeof setTimeout> | undefined
  const noteNsFallback = (wanted: string) => {
    setNsNotice(`Couldn't open namespace "${namespaceLabel(wanted)}" — no access, or it no longer exists.`)
    clearTimeout(nsNoticeTimer)
    nsNoticeTimer = setTimeout(() => setNsNotice(null), 10_000)
  }

  // Holds the previous context while the list is empty during a switch. The picker then knows that
  // the namespace was carried over and needs no notice.
  let nsResolvedCtx: string | null = null
  createEffect(() => [namespaceList(), namespace()] as const, ([list, wanted]) => {
    if (list.length === 0) return
    const c = untrack(ctx)
    const pick = decideNamespacePick(list, wanted, c, nsResolvedCtx)
    if (pick) {
      if (pick.notify && wanted) noteNsFallback(wanted)
      setNamespace(pick.name)
      setNsFlash((t) => t + 1)
    }
    nsResolvedCtx = c
  })

  return {
    contextsError,
    refetchContexts,
    contextsInfo,
    authFailed,
    namespacesError,
    namespacesLoading,
    refetchNamespaces,
    mergedNamespaces,
    recordSummary,
    noNamespaces,
    connState,
    setConnState,
    connected,
    nsFlash,
    jumpToTrouble,
    nsNotice,
    setNsNotice,
  }
}
