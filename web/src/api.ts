// EventSource cannot send custom headers. It needs none, because the auth proxy adds the identity.

import type { Capacity, Health, KGraph, Patch } from './types'

const base = '/api/v1'

const ctxBase = (ctx: string) => `${base}/contexts/${encodeURIComponent(ctx)}`

type ContextStatus = 'pending' | 'syncing' | 'ready' | 'error'

interface ContextInfo {
  name: string
  status: ContextStatus
  error?: string
}

// `version` is git-describe output, such as "v0.3.0-5-gabc1234-dirty". `commit` is the full SHA.
export interface BuildInfo {
  version: string
  commit: string
}

export interface ContextsResponse {
  // false in-cluster, where the only context needs no switcher
  enabled: boolean
  default: string
  contexts: ContextInfo[]
  build: BuildInfo
}

export async function fetchContexts(): Promise<ContextsResponse> {
  const res = await fetch(`${base}/contexts`)
  if (!res.ok) throw new ApiError(`contexts: ${res.status}`, res.status)
  return (await res.json()) as ContextsResponse
}

export interface NamespaceInfo {
  name: string
  health: Health
  nonReady?: number // non-Healthy resources
}

export interface NamespacesStreamHandlers {
  // The full list each time. The server resends it after any cache change, even when the list
  // itself is the same.
  namespaces: (list: NamespaceInfo[]) => void
  error?: () => void
}

// A proxy or NAT can stall a stream without an `error`, so EventSource never retries. The server
// sends `ping` about every 15 s. If nothing arrives within SSE_STALE_MS, open a new EventSource.
// The graph and namespace feeds then restart with a full snapshot. Log streams resend a recent
// tail, which logResume.ts filters.
const SSE_STALE_MS = 40_000 // survives two missed pings
const SSE_BACKOFF_MAX_MS = 120_000

function watchedEventSource(
  url: string,
  handlers: {
    events: Record<string, (e: MessageEvent) => void>
    onError?: () => void
    onOpen?: () => void
  },
): () => void {
  let es: EventSource | undefined
  let timer: ReturnType<typeof setTimeout> | undefined
  let gen = 0 // guards against a late handler of a replaced source
  let backoff = SSE_STALE_MS
  let closed = false

  const arm = (ms: number) => {
    clearTimeout(timer)
    timer = setTimeout(reconnect, ms)
  }
  const alive = () => {
    backoff = SSE_STALE_MS
    arm(SSE_STALE_MS)
  }
  function reconnect() {
    if (closed) return
    backoff = Math.min(backoff * 1.5, SSE_BACKOFF_MAX_MS)
    // Arm again, because the new connection can stall too.
    arm(Math.min(backoff * (0.8 + Math.random() * 0.4), SSE_BACKOFF_MAX_MS))
    connect()
  }
  function connect() {
    const myGen = ++gen
    es?.close()
    const src = new EventSource(url)
    es = src
    const fresh = () => !closed && myGen === gen
    src.addEventListener('open', () => {
      if (!fresh()) return
      alive()
      handlers.onOpen?.()
    })
    src.addEventListener('ping', () => fresh() && alive())
    for (const [name, fn] of Object.entries(handlers.events)) {
      src.addEventListener(name, (e) => {
        if (!fresh()) return
        alive()
        fn(e as MessageEvent)
      })
    }
    // Keep the timer armed: EventSource retries a lost connection, but not an HTTP error such as 503.
    src.onerror = () => fresh() && handlers.onError?.()
  }
  // Browsers can suspend the timers and streams of a background tab. Give the stream time to
  // recover before replacing it.
  const onVisible = () => {
    if (!closed && document.visibilityState === 'visible') arm(SSE_STALE_MS)
  }
  document.addEventListener('visibilitychange', onVisible)

  const start = () => {
    connect()
    arm(SSE_STALE_MS)
  }
  // Chrome keeps the page alive for the Back button after a navigation. Its open streams then use
  // up the six HTTP/1.1 connections that a browser allows per host, and the next page cannot load.
  const onPageHide = () => {
    gen++
    clearTimeout(timer)
    es?.close()
  }
  const onPageShow = (e: PageTransitionEvent) => {
    if (e.persisted) start()
  }
  window.addEventListener('pagehide', onPageHide)
  window.addEventListener('pageshow', onPageShow)

  start()
  return () => {
    closed = true
    clearTimeout(timer)
    document.removeEventListener('visibilitychange', onVisible)
    window.removeEventListener('pagehide', onPageHide)
    window.removeEventListener('pageshow', onPageShow)
    es?.close()
  }
}

export function streamNamespaces(ctx: string, h: NamespacesStreamHandlers): () => void {
  return watchedEventSource(`${ctxBase(ctx)}/namespaces/stream`, {
    events: {
      namespaces: (e) => h.namespaces((JSON.parse(e.data) as { namespaces?: NamespaceInfo[] }).namespaces ?? []),
    },
    onError: () => h.error?.(),
  })
}

export async function fetchKinds(ctx: string): Promise<Record<string, string>> {
  const res = await fetch(`${ctxBase(ctx)}/kinds`)
  if (!res.ok) throw new Error(`kinds: ${res.status}`)
  return ((await res.json()) as { shortNames?: Record<string, string> }).shortNames ?? {}
}

// Stands for cluster-scoped resources in URLs. Namespace names cannot contain "_", so it never
// collides with a real one.
export const CLUSTER_SCOPE = '__cluster__'

export type ManifestFormat = 'yaml' | 'json'

export class ApiError extends Error {
  readonly status: number
  constructor(message: string, status: number) {
    super(message)
    this.status = status
  }
}

// kd's own policy denied the request, so the user must ask an admin instead of retrying.
export const isForbidden = (err: unknown): boolean => err instanceof ApiError && err.status === 403

// The trailing dot explicitly selects the core group; a bare kind is the legacy lookup.
export function resourceKind(node: { kind: string; apiVersion?: string }): string {
  if (!node.apiVersion) return node.kind
  const slash = node.apiVersion.indexOf('/')
  return `${node.kind}.${slash < 0 ? '' : node.apiVersion.slice(0, slash)}`
}

export async function fetchResource(
  ctx: string,
  ns: string,
  kind: string,
  name: string,
  format: ManifestFormat,
): Promise<string> {
  const res = await fetch(
    `${ctxBase(ctx)}/namespaces/${encodeURIComponent(ns)}/resources/${kind}/${encodeURIComponent(name)}?format=${format}`,
  )
  if (!res.ok) throw new ApiError(`resource: ${res.status}`, res.status)
  return res.text()
}

export interface EventEntry {
  type: string // Normal | Warning
  reason: string
  message: string
  count: number
  last: string // RFC3339
  source?: string // "Kind/name" of the involvedObject, for events of descendants
}

export interface EventStreamHandlers {
  // The full, newest-first list each time it changes.
  events: (list: EventEntry[]) => void
  error?: () => void
}

export function streamEvents(ctx: string, ns: string, kind: string, name: string, h: EventStreamHandlers): () => void {
  // An empty namespace would give `namespaces//…`, which the server answers with 307 and then 404.
  return watchedEventSource(
    `${ctxBase(ctx)}/namespaces/${encodeURIComponent(ns || CLUSTER_SCOPE)}/resources/${kind}/${encodeURIComponent(name)}/events/stream`,
    {
      events: { events: (e) => h.events((JSON.parse(e.data) as { events?: EventEntry[] }).events ?? []) },
      onError: h.error,
    },
  )
}

// Computed by the server for the whole namespace. It matches graph.Summary.
export interface NamespaceSummary {
  health: Health
  nonReady?: number
}

export interface GraphStreamHandlers {
  snapshot: (g: KGraph) => void
  patch: (p: Patch) => void
  summary?: (s: NamespaceSummary) => void
  // All Nodes and Pods of the cluster, independent of the namespace graph.
  capacity?: (c: Capacity) => void
  error?: () => void
}

export function streamGraph(ctx: string, ns: string, h: GraphStreamHandlers): () => void {
  return watchedEventSource(`${ctxBase(ctx)}/namespaces/${encodeURIComponent(ns)}/graph/stream`, {
    events: {
      snapshot: (e) => h.snapshot(JSON.parse(e.data)),
      patch: (e) => h.patch(JSON.parse(e.data)),
      summary: (e) => h.summary?.(JSON.parse(e.data) as NamespaceSummary),
      capacity: (e) => h.capacity?.(JSON.parse(e.data) as Capacity),
    },
    onError: () => h.error?.(),
  })
}

export interface LogEntry {
  pod: string
  container?: string // set when the logs of several containers are merged
  time?: string // RFC3339Nano, absent when the kubelet line lacks a valid timestamp
  line: string
}

export interface LogStreamHandlers {
  log: (entry: LogEntry) => void
  // Only the previous-logs dump ends with `done`. It separates "finished, empty" from "still
  // streaming".
  done?: () => void
  // The resource was deleted. A rollout with no Pods for a moment does not send it.
  gone?: () => void
  open?: () => void
  error?: () => void
}

// For a workload, the server merges the logs of every descendant Pod.
export function streamLogs(
  ctx: string,
  ns: string,
  kind: string,
  name: string,
  opts: { container?: string; tailLines?: number; previous?: boolean },
  h: LogStreamHandlers,
): () => void {
  const params = new URLSearchParams({ follow: opts.previous ? 'false' : 'true' })
  if (opts.container) params.set('container', opts.container)
  if (opts.tailLines != null) params.set('tailLines', String(opts.tailLines))
  if (opts.previous) params.set('previous', 'true')
  // LogViewer compares stamps to drop lines re-sent after a reconnect, and sorts merged views by
  // them because each container's tail arrives as one batch.
  params.set('timestamps', 'true')
  return watchedEventSource(
    `${ctxBase(ctx)}/namespaces/${encodeURIComponent(ns || CLUSTER_SCOPE)}/resources/${kind}/${encodeURIComponent(name)}/log/stream?${params}`,
    {
      events: {
        log: (e) => h.log(JSON.parse(e.data) as LogEntry),
        done: () => h.done?.(),
        gone: () => h.gone?.(),
      },
      onError: () => h.error?.(),
      onOpen: () => h.open?.(),
    },
  )
}
