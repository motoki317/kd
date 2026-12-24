// The graph stream reports the health of the open namespace at once. The namespace list can be up
// to 15 s behind. Merging both here keeps a row's last live value after the operator leaves the
// namespace, so its dot does not flip back to an old state.

import { createMemo, createStore, type Accessor } from 'solid-js'
import type { NamespaceInfo, NamespaceSummary } from './api'
import { mergeNamespaceHealth, type LiveHealth } from './ns'

export function createLiveHealth(deps: {
  ctx: Accessor<string | null>
  namespaceList: Accessor<NamespaceInfo[]>
  pollGen: Accessor<number>
}) {
  const { ctx, namespaceList, pollGen } = deps
  const [liveByNs, setLiveByNs] = createStore<Record<string, LiveHealth>>({})

  // EventSource.close() does not cancel events that are already queued. A late event from the
  // previous context must not overwrite a namespace of the same name.
  const recordSummary = (eventCtx: string, ns: string, summary: NamespaceSummary) => {
    if (eventCtx !== ctx()) return
    setLiveByNs((live) => {
      live[ns] = { health: summary.health, nonReady: summary.nonReady, gen: pollGen(), ctx: eventCtx }
    })
  }

  const mergedNamespaces = createMemo(() => mergeNamespaceHealth(namespaceList(), liveByNs, pollGen(), ctx()))

  return { mergedNamespaces, recordSummary }
}
