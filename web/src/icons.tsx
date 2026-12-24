import { Show } from 'solid-js'
import type { JSX } from '@solidjs/web'
import { K8S_ICONS, type K8sIconPaint } from './k8sIconPaths'

// © The Argo Project Authors / The Kubernetes Authors, Apache-2.0. Attribution and license text in
// NOTICE.

// Inheriting the container stroke outlines filled glyphs and closes up dashed borders.
const paintPath = (p: K8sIconPaint, color: string): JSX.Element => (
  <path
    d={p.d}
    fill={p.fill ? color : 'none'}
    fill-rule={p.fillRule}
    stroke={p.stroke ? color : 'none'}
    stroke-width={p.stroke ? p.strokeWidth : undefined}
    stroke-dasharray={p.strokeDasharray}
    stroke-linecap={p.stroke ? (p.strokeLinecap ?? 'butt') : undefined}
    stroke-linejoin={p.stroke ? (p.strokeLinejoin ?? 'miter') : undefined}
  />
)

// A hole erases its region from everything painted before it, so that the tinted card shows
// through. In the mask, white keeps and black erases. The counter gives each mask its own id,
// because the same glyph appears on many cards. The white rectangle needs stroke="none": it would
// inherit the container's gray stroke, and gray is half transparent in a mask.
let maskSeq = 0
const renderGlyph = (paints: K8sIconPaint[]): JSX.Element => {
  let acc: JSX.Element[] = []
  for (const p of paints) {
    if (p.hole) {
      if (acc.length === 0) continue
      const id = `kicon-hole-${maskSeq++}`
      acc = [
        <g mask={`url(#${id})`}>
          <mask id={id} maskUnits="userSpaceOnUse" x="-2" y="-2" width="18" height="18">
            <rect x="-2" y="-2" width="18" height="18" fill="#ffffff" stroke="none" />
            {paintPath(p, '#000000')}
          </mask>
          {acc}
        </g>,
      ]
    } else {
      acc.push(paintPath(p, 'currentColor'))
    }
  }
  return <>{acc}</>
}

const official = Object.fromEntries(
  Object.entries(K8S_ICONS).map(([kind, paints]) => [kind, () => renderGlyph(paints)]),
)

// Keep kd-drawn icons to built-in kinds; adding vendor glyphs turns this closed set into a
// per-vendor catalog.
const icons: Record<string, () => JSX.Element> = {
  ...official,
  Node: () => (
    <>
      <rect x="2" y="3" width="10" height="8" rx="1" />
      <line x1="2" y1="7" x2="12" y2="7" />
      <circle cx="4" cy="5" r="0.5" fill="currentColor" />
      <circle cx="4" cy="9" r="0.5" fill="currentColor" />
    </>
  ),
  APIService: () => (
    <>
      <rect x="3.5" y="3.5" width="7" height="5" rx="0.5" />
      <line x1="5" y1="3.5" x2="5" y2="2" />
      <line x1="9" y1="3.5" x2="9" y2="2" />
      <line x1="7" y1="8.5" x2="7" y2="11.5" />
    </>
  ),
  CSINode: () => (
    <>
      <ellipse cx="7" cy="3.5" rx="4" ry="1.2" />
      <line x1="3" y1="3.5" x2="3" y2="8.5" />
      <line x1="11" y1="3.5" x2="11" y2="8.5" />
      <path d="M 3 8.5 a 4 1.2 0 0 0 8 0" fill="none" />
      <line x1="5.5" y1="11" x2="8.5" y2="11" />
    </>
  ),
  CSIDriver: () => (
    <>
      <ellipse cx="6" cy="3.5" rx="3.5" ry="1.2" />
      <line x1="2.5" y1="3.5" x2="2.5" y2="9.5" />
      <line x1="9.5" y1="3.5" x2="9.5" y2="9.5" />
      <path d="M 2.5 9.5 a 3.5 1.2 0 0 0 7 0" fill="none" />
      <rect x="9" y="6" width="3.5" height="3" rx="0.5" />
    </>
  ),
  MutatingWebhookConfiguration: () => (
    <path d="M 2 3 L 12 3 L 9 7 L 9 11 L 5 11 L 5 7 z" />
  ),
  ValidatingWebhookConfiguration: () => (
    <>
      <path d="M 2 3 L 12 3 L 9 7 L 9 11 L 5 11 L 5 7 z" />
      <path d="M 5.5 5.5 L 7 7 L 9 4.5" stroke-width="1.5" />
    </>
  ),
  PodDisruptionBudget: () => (
    <path d="M 7 2 L 11.5 4 L 11.5 8 C 11.5 10 7 12 7 12 C 7 12 2.5 10 2.5 8 L 2.5 4 z" />
  ),
  PriorityClass: () => (
    <>
      <line x1="3.5" y1="3" x2="3.5" y2="12" />
      <line x1="10.5" y1="3" x2="10.5" y2="12" />
      <line x1="3.5" y1="5" x2="10.5" y2="5" />
      <line x1="3.5" y1="7.5" x2="10.5" y2="7.5" />
      <line x1="3.5" y1="10" x2="10.5" y2="10" />
    </>
  ),
}

// At most two letters, because three are unreadable at card size.
export function kindInitials(kind: string): string {
  const caps = kind.match(/[A-Z]/g) ?? []
  if (caps.length > 0) return caps.slice(0, 2).join('')
  return (kind[0] ?? '?').toUpperCase()
}

// The text needs its own paint: the container sets fill: none, and an inherited stroke would blur
// letters of this size.
const fallback = (kind: string) => () => {
  const initials = kindInitials(kind)
  return (
    <>
      <circle cx="7" cy="7" r="5.5" />
      <text
        x="7"
        y="7"
        text-anchor="middle"
        dominant-baseline="central"
        font-size={initials.length > 1 ? '5' : '6'}
        font-weight="600"
        fill="currentColor"
        stroke="none"
      >
        {initials}
      </text>
    </>
  )
}

// Returns a fragment. The caller wraps it in a <g> that sets stroke, fill, and transform.
export function kindIcon(kind: string): JSX.Element {
  return (icons[kind] ?? fallback(kind))()
}

export function hasKindIcon(kind: string): boolean {
  return kind in icons
}

// Returns only the paths, so that each caller sets its own size.
export function ExpandGlyph(props: { expanded: boolean }): JSX.Element {
  return (
    <Show
      when={props.expanded}
      fallback={
        <path
          d="M2 5 L2 2 L5 2 M9 2 L12 2 L12 5 M12 9 L12 12 L9 12 M5 12 L2 12 L2 9"
          fill="none"
          stroke="currentColor"
          stroke-width="1.5"
          stroke-linecap="round"
          stroke-linejoin="round"
        />
      }
    >
      <path
        d="M5 2 L5 5 L2 5 M9 2 L9 5 L12 5 M12 9 L9 9 L9 12 M2 9 L5 9 L5 12"
        fill="none"
        stroke="currentColor"
        stroke-width="1.5"
        stroke-linecap="round"
        stroke-linejoin="round"
      />
    </Show>
  )
}

// Reads a roleRef ("ClusterRole/bar") or a subject ("ServiceAccount: ns/sa").
export function kindFromRef(ref: string): string {
  const slash = ref.indexOf('/')
  const colon = ref.indexOf(':')
  // A ServiceAccount subject contains both separators, and the first one ends the kind.
  if (colon !== -1 && (slash === -1 || colon < slash)) return ref.slice(0, colon).trim()
  if (slash !== -1) return ref.slice(0, slash).trim()
  return ''
}
