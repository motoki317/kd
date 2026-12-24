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

// The server sends `ping` about every 15 s, because a proxy or NAT can stall a stream without
// closing it.
const STALE_MS = 40_000 // survives two missed pings
const RETRY_MIN_MS = 3_000
const RETRY_MAX_MS = 30_000

// Reconnects until it is closed. The graph and namespace feeds then restart with a full snapshot.
// Log streams resend a recent tail, which logResume.ts filters.
function openStream(
  path: string,
  handlers: {
    events: Record<string, (data: any) => void>
    onError?: () => void
    onOpen?: () => void
  },
): () => void {
  const url = new URL(path, window.location.href)
  url.protocol = url.protocol === 'https:' ? 'wss:' : 'ws:'
  let ws: WebSocket | undefined
  let timer: ReturnType<typeof setTimeout> | undefined
  let retry = RETRY_MIN_MS

  const arm = (ms: number) => {
    clearTimeout(timer)
    timer = setTimeout(connect, ms)
  }
  function connect() {
    ws?.close()
    const socket = new WebSocket(url)
    ws = socket
    arm(STALE_MS)
    // A replaced socket can still deliver events.
    const fresh = () => ws === socket
    socket.onopen = () => {
      if (!fresh()) return
      arm(STALE_MS)
      handlers.onOpen?.()
    }
    socket.onmessage = (e) => {
      if (!fresh()) return
      retry = RETRY_MIN_MS
      arm(STALE_MS)
      const { event, data } = JSON.parse(e.data)
      handlers.events[event]?.(data)
    }
    socket.onclose = () => {
      if (!fresh()) return
      // The jitter spreads the tabs that reconnect after a server restart.
      arm(retry * (0.8 + Math.random() * 0.4))
      retry = Math.min(retry * 2, RETRY_MAX_MS)
      handlers.onError?.()
    }
  }
  // Browsers can suspend the timers and streams of a background tab. Give the stream time to
  // recover before replacing it.
  const onVisible = () => {
    if (document.visibilityState === 'visible' && ws?.readyState === WebSocket.OPEN) arm(STALE_MS)
  }
  document.addEventListener('visibilitychange', onVisible)

  connect()
  return () => {
    clearTimeout(timer)
    document.removeEventListener('visibilitychange', onVisible)
    const socket = ws
    ws = undefined
    socket?.close()
  }
}

export function streamNamespaces(ctx: string, h: NamespacesStreamHandlers): () => void {
  return openStream(`${ctxBase(ctx)}/namespaces/stream`, {
    events: {
      namespaces: (d: { namespaces?: NamespaceInfo[] }) => h.namespaces(d.namespaces ?? []),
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
  return openStream(
    `${ctxBase(ctx)}/namespaces/${encodeURIComponent(ns || CLUSTER_SCOPE)}/resources/${kind}/${encodeURIComponent(name)}/events/stream`,
    {
      events: { events: (d: { events?: EventEntry[] }) => h.events(d.events ?? []) },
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
  // The server cannot reach the cluster API, so the graph can be out of date.
  apiDown?: (down: boolean) => void
  error?: () => void
}

export function streamGraph(ctx: string, ns: string, h: GraphStreamHandlers): () => void {
  return openStream(`${ctxBase(ctx)}/namespaces/${encodeURIComponent(ns)}/graph/stream`, {
    events: {
      snapshot: h.snapshot,
      patch: h.patch,
      summary: (s: NamespaceSummary) => h.summary?.(s),
      capacity: (c: Capacity) => h.capacity?.(c),
      ping: (p: { apiDown?: boolean }) => h.apiDown?.(p.apiDown ?? false),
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
  return openStream(
    `${ctxBase(ctx)}/namespaces/${encodeURIComponent(ns || CLUSTER_SCOPE)}/resources/${kind}/${encodeURIComponent(name)}/log/stream?${params}`,
    {
      events: {
        log: h.log,
        done: () => h.done?.(),
        gone: () => h.gone?.(),
      },
      onError: () => h.error?.(),
      onOpen: () => h.open?.(),
    },
  )
}
