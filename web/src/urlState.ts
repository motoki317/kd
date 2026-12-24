import { createEffect, createSignal, type Accessor } from 'solid-js'
import { resourceKind, type ContextsResponse } from './api'
import type { CapResource } from './resource'
import { GROUP_OPTIONS } from './components/topology/Toolbar'
import { toggleInSet } from './filterToggle'
import { readPref, readRawPref, writePref } from './prefs'
import { parseRels } from './relationships'
import type { GroupBy, KNode, RelCategory } from './types'

const GROUP_IDS = GROUP_OPTIONS.map((g) => g.id)
export const DEFAULT_RELS = (): Set<RelCategory> => new Set<RelCategory>(['ownership'])

export function createUrlState() {
  // The URL wins, then localStorage, then the default.
  const params = new URLSearchParams(location.search)
  const [ctx, setCtx] = createSignal<string | null>(params.get('ctx'))
  const [namespace, setNamespace] = createSignal<string | null>(params.get('ns'))
  const urlGroup = params.get('group') as GroupBy
  const [groupBy, setGroupBy] = createSignal<GroupBy>(
    GROUP_IDS.includes(urlGroup) ? urlGroup : readPref('kd:groupBy', 'relationship', GROUP_IDS),
  )
  createEffect(groupBy, (group) => writePref('kd:groupBy', group))
  const [relFilter, setRelFilter] = createSignal<Set<RelCategory>>(
    parseRels(params.get('rels')) ?? parseRels(readRawPref('kd:rels')) ?? DEFAULT_RELS(),
  )
  createEffect(relFilter, (rels) => writePref('kd:rels', [...rels].sort().join(',')))
  // Part of the URL, or a shared link about memory would open on CPU.
  const urlCapRes = params.get('capRes')
  const [capResource, setCapResource] = createSignal<CapResource>(
    urlCapRes === 'cpu' || urlCapRes === 'memory' ? urlCapRes : readPref('kd:capRes', 'cpu', ['cpu', 'memory']),
  )
  createEffect(capResource, (res) => writePref('kd:capRes', res))
  // Off by default, so that the canvas shows the tree.
  const [showOrphaned, setShowOrphaned] = createSignal(
    params.get('orphans') === '1' || (params.get('orphans') === null && readRawPref('kd:orphans') === '1'),
  )
  createEffect(showOrphaned, (show) => writePref('kd:orphans', show ? '1' : '0'))
  const toggleRel = (c: RelCategory, solo = false) => setRelFilter((cur) => toggleInSet(cur, c, solo))
  const urlKinds = params.get('kinds')
  const [kindFilter, setKindFilter] = createSignal<Set<string>>(
    new Set(urlKinds ? urlKinds.split(',').filter(Boolean) : []),
  )
  const toggleKind = (k: string, solo = false) => setKindFilter((cur) => toggleInSet(cur, k, solo))
  // App restores it, because it must wait for the first snapshot.
  const initialSel = params.get('sel')
  return {
    ctx,
    setCtx,
    namespace,
    setNamespace,
    groupBy,
    setGroupBy,
    relFilter,
    setRelFilter,
    toggleRel,
    capResource,
    setCapResource,
    showOrphaned,
    setShowOrphaned,
    kindFilter,
    setKindFilter,
    toggleKind,
    initialSel,
  }
}

export function createUrlSync(deps: {
  ctx: Accessor<string | null>
  contextsInfo: Accessor<ContextsResponse | null>
  namespace: Accessor<string | null>
  groupBy: Accessor<GroupBy>
  relFilter: Accessor<Set<RelCategory>>
  capResource: Accessor<CapResource>
  showOrphaned: Accessor<boolean>
  kindFilter: Accessor<Set<string>>
  selectedNode: Accessor<KNode | null>
}): void {
  const { ctx, contextsInfo, namespace, groupBy, relFilter, capResource, showOrphaned, kindFilter, selectedNode } = deps
  // Replaces the entry, so that Back does not step through filters. ctx is left out only once the
  // server reports no switcher (in-cluster). While the contexts are unknown it stays, or a reload
  // during an outage would open the default cluster. Search and health filter are left out because
  // they belong to one investigation.
  createEffect(() => {
    const p = new URLSearchParams()
    if (ctx() && contextsInfo()?.enabled !== false) p.set('ctx', ctx()!)
    if (namespace()) p.set('ns', namespace()!)
    // Defaults are left out. An empty `?rels=` is written, because "all relationships off" is not
    // the default.
    if (groupBy() !== 'relationship') p.set('group', groupBy())
    const rels = [...relFilter()].sort().join(',')
    if (rels !== 'ownership') p.set('rels', rels)
    if (capResource() !== 'cpu') p.set('capRes', capResource())
    if (showOrphaned()) p.set('orphans', '1')
    // The namespace is added when it differs from the open one, because the Nodes view can select
    // any Pod.
    const n = selectedNode()
    if (n) p.set('sel', n.namespace && n.namespace !== namespace() ? `${resourceKind(n)}/${n.namespace}/${n.name}` : `${resourceKind(n)}/${n.name}`)
    if (kindFilter().size > 0) p.set('kinds', [...kindFilter()].sort().join(','))
    return p.toString()
  }, (query) => {
    let retry: ReturnType<typeof setTimeout> | undefined
    const write = () => {
      try {
        history.replaceState(null, '', `${location.pathname}?${query}`)
      } catch {
        // Browsers limit how often a page may change its URL. A held arrow key reaches that limit.
        retry = setTimeout(write, 1000)
      }
    }
    write()
    return () => clearTimeout(retry)
  })
}
