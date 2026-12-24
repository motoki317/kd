// The sidebar and the favicon must read the same list, or they disagree about trouble.

import { createEffect, createMemo, createProjection, type Accessor } from 'solid-js'
import { CLUSTER_SCOPE, type NamespaceInfo } from './api'
import { faviconDataUrl, worstHealth } from './favicon'

export function createSidebarHealth(deps: {
  mergedNamespaces: Accessor<NamespaceInfo[]>
}) {
  const { mergedNamespaces } = deps
  // A plain memo would give <For> a new object for the changed namespace, and the row would
  // flicker. The projection updates the row in place.
  const sidebarNs = createProjection<NamespaceInfo[]>(() => mergedNamespaces(), [], { key: 'name' })

  // The whole cluster, not only the open namespace: the tab must show trouble in the others too.
  const counts = createMemo(() => {
    const c: Record<string, number> = {}
    for (const n of sidebarNs) if (n.name !== CLUSTER_SCOPE) c[n.health] = (c[n.health] ?? 0) + 1
    return c
  })

  createEffect(() => worstHealth(counts()), (worst) => {
    const link = document.querySelector<HTMLLinkElement>('link[rel="icon"]')
    if (link) link.href = worst ? faviconDataUrl(worst) : '/favicon.svg'
  })

  return { sidebarNs }
}
