import { createSignal } from 'solid-js'
import { relativeAge } from './time'
import type { KEdge, KNode } from './types'

export function relativeName(name: string, ownerName?: string): string {
  if (ownerName && name.length > ownerName.length + 1 && name.startsWith(ownerName + '-')) {
    return name.slice(ownerName.length + 1)
  }
  return name
}

// Every node of a cloud cluster repeats the same DNS domain, which pushes the unique hostname out
// of view. Callers keep the full name in a tooltip.
export function shortNodeName(name: string): string {
  const dot = name.indexOf('.')
  return dot > 0 ? name.slice(0, dot) : name
}

// A signal, so that cards drawn before the /kinds response pick up the labels.
const [serverShortNames, setServerShortNames] = createSignal<Record<string, string>>({})
export { setServerShortNames }

// Only built-in kinds without an API short name. Do not add kinds that the cluster abbreviates,
// because the copy can drift, or vendor CRDs, because invented labels can collide.
const KIND_SHORT_LABELS: Record<string, string> = {
  Secret: 'SECRT',
  Group: 'GRP',
  ClusterRole: 'CROLE',
  RoleBinding: 'RB',
  ClusterRoleBinding: 'CRB',
  APIService: 'APISVC',
  CSINode: 'CSI',
  CSIDriver: 'CSIDRV',
  MutatingWebhookConfiguration: 'MWHK',
  ValidatingWebhookConfiguration: 'VWHK',
}

export function kindShortLabel(kind: string): string {
  const api = serverShortNames()[kind]
  if (api) return api.toUpperCase()
  return KIND_SHORT_LABELS[kind] ?? kind.toUpperCase()
}

// SVG <text> ignores text-overflow. The icon column is about 44px wide, which fits 7 characters.
const CARD_KIND_MAX = 7
export function cardKindLabel(kind: string): string {
  const s = kindShortLabel(kind)
  return s.length <= CARD_KIND_MAX ? s : s.slice(0, CARD_KIND_MAX - 1) + '…'
}

// Only short names that are not a substring of the kind. "rs", "ds", and "cm" are left out because
// they match too much.
const KIND_ALIASES: Record<string, string[]> = {
  Service: ['svc'],
  StatefulSet: ['sts'],
  PersistentVolumeClaim: ['pvc'],
  CustomResourceDefinition: ['crd'],
  PersistentVolume: ['pv'],
  StorageClass: ['sc'],
  HorizontalPodAutoscaler: ['hpa'],
  PodDisruptionBudget: ['pdb'],
  NetworkPolicy: ['netpol'],
  ResourceQuota: ['quota'],
  MutatingWebhookConfiguration: ['mwhk', 'mwc'],
  ValidatingWebhookConfiguration: ['vwhk', 'vwc'],
}

export function kindAliases(kind: string): string[] {
  return KIND_ALIASES[kind] ?? []
}

// Keep the tail because it holds the unique suffix of a generated name.
export function middleTruncate(s: string, max = 22): string {
  if (s.length <= max) return s
  const head = Math.ceil((max - 1) / 2)
  const tail = Math.floor((max - 1) / 2)
  return s.slice(0, head) + '…' + s.slice(s.length - tail)
}

// At NODE_WIDTH=220 the text column is about 162px: 22 characters of bold 13px, or 28 of 11px.
const CARD_NAME_MAX = 22
const CARD_STATUS_MAX = 24

// Shows that the owner prefix was removed. Without it a shortened name looks like a full one.
const PREFIX_MARK = '…'

export function cardName(name: string, ownerName?: string): string {
  const rel = relativeName(name, ownerName)
  if (rel !== name) return PREFIX_MARK + middleTruncate('-' + rel, CARD_NAME_MAX - PREFIX_MARK.length)
  return middleTruncate(name, CARD_NAME_MAX)
}

// Scans every edge type, so an instance of a custom resource also shortens under its template. The
// longest prefix wins, so a Pod shortens under its ReplicaSet, not its Deployment.
export function prefixParentNames(nodes: KNode[], edges: KEdge[]): Map<string, string> {
  const nameById = new Map(nodes.map((n) => [n.id, n.name]))
  const parents = new Map<string, string>()
  for (const e of edges) {
    const parent = nameById.get(e.from)
    const child = nameById.get(e.to)
    if (parent === undefined || child === undefined) continue
    if (child.length <= parent.length + 1 || !child.startsWith(parent + '-')) continue
    const cur = parents.get(e.to)
    if (cur === undefined || parent.length > cur.length) parents.set(e.to, parent)
  }
  return parents
}

// Shared by the card tooltip and the screen-reader announcement so that they cannot drift apart.
function nodeHead(n: KNode): string[] {
  const parts = [`${n.kind} ${n.name}`]
  if (n.status) parts.push(n.status)
  if (n.message) parts.push(n.message)
  return parts
}

export function cardTitle(n: KNode, now: Date): string {
  const lines = nodeHead(n)
  const meta: string[] = []
  if (n.createdAt) meta.push(`${relativeAge(n.createdAt, now)} old`)
  if (n.host) meta.push(`on ${n.host}`)
  if ((n.restarts ?? 0) > 0) meta.push(`↻ ${n.restarts} restarts`)
  if (meta.length > 0) lines.push(meta.join(' · '))
  return lines.join('\n')
}

export function selectionLabel(n: KNode | null | undefined): string {
  if (!n) return ''
  return `Selected ${nodeHead(n).join(', ')}`
}

// Cut the end, because the reason comes first: "Init:CrashLoop…".
export function cardStatus(status: string): string {
  if (status.length <= CARD_STATUS_MAX) return status
  return status.slice(0, CARD_STATUS_MAX - 1) + '…'
}

// Not full English rules, only the Kind names that kd shows. "Endpoints" is already plural.
export function pluralizeKind(kind: string, n: number): string {
  if (n === 1 || kind.endsWith('s')) return kind
  if (/[^aeiou]y$/i.test(kind)) return kind.slice(0, -1) + 'ies'
  return kind + 's'
}
