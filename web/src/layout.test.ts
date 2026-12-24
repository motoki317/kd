import { describe, expect, it } from 'vitest'
import { COLLAPSE_VISIBLE, connGroups, kindGroups, layoutGraph, layoutGraphByKind, layoutGraphWithOrphans, NODE_HEIGHT, NODE_WIDTH } from './layout'
import { CAP_BAR_H, CAP_BULLET_BAR_GAP, CAP_BULLET_BAR_H, CAP_BULLET_PAD, formatQuantity, layoutGraphByCapacity } from './capacityLayout'
import type { KEdge, KNode } from './types'

const nodes: KNode[] = [
  { id: 'dep', kind: 'Deployment', name: 'web', health: 'Healthy' },
  { id: 'rs', kind: 'ReplicaSet', name: 'web-x', health: 'Healthy' },
  { id: 'p1', kind: 'Pod', name: 'web-x-1', health: 'Healthy' },
  { id: 'p2', kind: 'Pod', name: 'web-x-2', health: 'Progressing' },
]
const edges: KEdge[] = [
  { from: 'dep', to: 'rs', type: 'ownerReference' },
  { from: 'rs', to: 'p1', type: 'ownerReference' },
  { from: 'rs', to: 'p2', type: 'ownerReference' },
]

describe('layoutGraph', () => {
  it('positions every node and sizes the canvas', () => {
    const l = layoutGraph(nodes, edges)
    expect(l.nodes).toHaveLength(4)
    for (const n of l.nodes) {
      expect(Number.isFinite(n.x)).toBe(true)
      expect(Number.isFinite(n.y)).toBe(true)
      expect(n.width).toBe(NODE_WIDTH)
      expect(n.height).toBe(NODE_HEIGHT)
    }
    expect(l.width).toBeGreaterThan(0)
    expect(l.height).toBeGreaterThan(0)
  })

  it('drops edges with a missing endpoint instead of throwing', () => {
    const l = layoutGraph(nodes, [...edges, { from: 'rs', to: 'ghost', type: 'ownerReference' }])
    expect(l.edges).toHaveLength(3)
  })

  it('stacks disconnected trees in a single vertical column, never side by side', () => {
    const many: KNode[] = []
    const manyEdges: KEdge[] = []
    for (let i = 0; i < 8; i++) {
      const tag = String.fromCharCode(97 + i)
      many.push({ id: `d${i}`, kind: 'Deployment', name: `app-${tag}`, health: 'Healthy' })
      many.push({ id: `p${i}`, kind: 'Pod', name: `app-${tag}-0`, health: 'Healthy' })
      manyEdges.push({ from: `d${i}`, to: `p${i}`, type: 'ownerReference' })
    }
    const l = layoutGraph(many, manyEdges)
    expect(l.nodes).toHaveLength(16)

    const band = (i: number) => {
      const ns = l.nodes.filter((n) => n.id === `d${i}` || n.id === `p${i}`)
      return {
        top: Math.min(...ns.map((n) => n.y - n.height / 2)),
        bottom: Math.max(...ns.map((n) => n.y + n.height / 2)),
        left: Math.min(...ns.map((n) => n.x - n.width / 2)),
      }
    }
    const bands = Array.from({ length: 8 }, (_, i) => band(i)).sort((a, b) => a.top - b.top)
    for (let i = 1; i < bands.length; i++) expect(bands[i].top).toBeGreaterThanOrEqual(bands[i - 1].bottom)
    const lefts = bands.map((b) => b.left)
    expect(Math.max(...lefts) - Math.min(...lefts)).toBeLessThan(1)
    expect(l.width).toBeLessThan(NODE_WIDTH * 4)
    expect(l.height).toBeGreaterThan(NODE_HEIGHT * 6)
  })

  it('keeps a tree in its row (stable order) as another tree gains a pod', () => {
    // alpha sorts first, so growth in bravo must not move it.
    const nodes0: KNode[] = [
      { id: 'da', kind: 'Deployment', name: 'alpha', health: 'Healthy' },
      { id: 'pa', kind: 'Pod', name: 'alpha-0', health: 'Healthy' },
      { id: 'db', kind: 'Deployment', name: 'bravo', health: 'Healthy' },
      { id: 'pb0', kind: 'Pod', name: 'bravo-0', health: 'Healthy' },
    ]
    const edges0: KEdge[] = [
      { from: 'da', to: 'pa', type: 'ownerReference' },
      { from: 'db', to: 'pb0', type: 'ownerReference' },
    ]
    const ay0 = layoutGraph(nodes0, edges0).nodes.find((n) => n.id === 'da')!.y
    const nodes1: KNode[] = [...nodes0, { id: 'pb1', kind: 'Pod', name: 'bravo-1', health: 'Healthy' }]
    const edges1: KEdge[] = [...edges0, { from: 'db', to: 'pb1', type: 'ownerReference' }]
    const l1 = layoutGraph(nodes1, edges1)
    expect(l1.nodes.find((n) => n.id === 'da')!.y).toBe(ay0)
    expect(l1.nodes.find((n) => n.id === 'da')!.y).toBeLessThan(l1.nodes.find((n) => n.id === 'db')!.y)
  })

  it('folds a crowded same-kind sibling group even when the siblings own subtrees (status-agnostic)', () => {
    // Some Workflows own Pods, so findHubs does not treat the group as leaves.
    const tmpl: KNode = { id: 'tmpl', kind: 'WorkflowTemplate', name: 'build', health: 'Healthy' }
    const wfs: KNode[] = []
    const pods: KNode[] = []
    const e: KEdge[] = []
    for (let i = 0; i < 6; i++) {
      const id = `wf${i}`
      wfs.push({ id, kind: 'Workflow', name: `wf-${i}`, health: 'Healthy' })
      e.push({ from: 'tmpl', to: id, type: 'refers' })
      // wf-0 stays visible as the head. wf-3 is in the middle and folds with its Pod.
      if (i % 3 === 0) {
        pods.push({ id: `${id}-pod`, kind: 'Pod', name: `${id}-pod`, health: 'Healthy' })
        e.push({ from: id, to: `${id}-pod`, type: 'ownerReference' })
      }
    }
    const l = layoutGraph([tmpl, ...wfs, ...pods], e)
    const pill = l.nodes.find((n) => n.collapse)
    expect(pill).toBeTruthy()
    expect(pill!.collapse!.groupKind).toBe('Workflow')
    expect(pill!.collapse!.hidden).toHaveLength(6 - COLLAPSE_VISIBLE)
    expect(l.nodes.filter((n) => n.kind === 'Workflow')).toHaveLength(COLLAPSE_VISIBLE)
    const drawnPodIds = new Set(l.nodes.filter((n) => n.kind === 'Pod').map((n) => n.id))
    expect(drawnPodIds.has('wf3-pod')).toBe(false)
    expect(drawnPodIds.has('wf0-pod')).toBe(true)
    expect(pill!.collapse!.hiddenDescendants!.some((n) => n.id === 'wf3-pod')).toBe(true)
    expect(l.edges.some((x) => x.from === 'tmpl' && x.to === pill!.id)).toBe(true)
    const expanded = layoutGraph([tmpl, ...wfs, ...pods], e, new Set([pill!.collapse!.key]))
    expect(expanded.nodes.filter((n) => n.kind === 'Workflow')).toHaveLength(6)
    expect(expanded.nodes.some((n) => n.id === 'wf3-pod')).toBe(true)
    expect(expanded.nodes.find((n) => n.collapse)!.collapse!.expanded).toBe(true)
  })

  it('frames a folded non-leaf sibling group and slots its pill between head and tail', () => {
    // Regression: this fold put its pill unframed at the top of the column.
    const tmpl: KNode = { id: 'wt', kind: 'WorkflowTemplate', name: 'build', health: 'Healthy' }
    const wfs: KNode[] = []
    const e: KEdge[] = []
    for (let i = 0; i < 8; i++) {
      const id = `wf${i}`
      wfs.push({ id, kind: 'Workflow', name: `wf-${String(i).padStart(2, '0')}`, health: 'Healthy' })
      e.push({ from: 'wt', to: id, type: 'refers' })
      // Makes every Workflow a non-leaf.
      e.push({ from: id, to: `${id}-pod`, type: 'ownerReference' })
    }
    const pods: KNode[] = wfs.map((w) => ({ id: `${w.id}-pod`, kind: 'Pod', name: `${w.id}-pod`, health: 'Healthy' as const }))
    const l = layoutGraph([tmpl, ...wfs, ...pods], e)

    const frames = connGroups(l)
    expect(frames.map((f) => f.key)).toEqual(['sib:wt:Workflow'])
    const pill = l.nodes.find((n) => n.collapse)!
    expect(pill.collapseGroup).toBe('sib:wt:Workflow')
    const visibleWfs = l.nodes.filter((n) => n.kind === 'Workflow')
    expect(visibleWfs).toHaveLength(COLLAPSE_VISIBLE)
    expect(visibleWfs.every((n) => n.collapseGroup === 'sib:wt:Workflow')).toBe(true)

    const head = visibleWfs.find((n) => n.name === 'wf-00')!
    const tail = visibleWfs.filter((n) => n.name !== 'wf-00').sort((a, b) => a.y - b.y)
    expect(head.y).toBeLessThan(pill.y)
    expect(pill.y).toBeLessThan(tail[0].y)
    expect(new Set(visibleWfs.concat(pill).map((n) => Math.round(n.x))).size).toBe(1)

    const podX = l.nodes.find((n) => n.kind === 'Pod')!.x
    expect(frames[0].x + frames[0].width).toBeLessThan(podX)
  })

  it('moves the pill to the bottom of the framed group when the sibling fold is expanded', () => {
    const tmpl: KNode = { id: 'wt', kind: 'WorkflowTemplate', name: 'build', health: 'Healthy' }
    const wfs: KNode[] = []
    const e: KEdge[] = []
    for (let i = 0; i < 8; i++) {
      const id = `wf${i}`
      wfs.push({ id, kind: 'Workflow', name: `wf-${String(i).padStart(2, '0')}`, health: 'Healthy' })
      e.push({ from: 'wt', to: id, type: 'refers' })
      e.push({ from: id, to: `${id}-pod`, type: 'ownerReference' })
    }
    const pods: KNode[] = wfs.map((w) => ({ id: `${w.id}-pod`, kind: 'Pod', name: `${w.id}-pod`, health: 'Healthy' as const }))
    const l = layoutGraph([tmpl, ...wfs, ...pods], e, new Set(['sib:wt:Workflow']))
    const pill = l.nodes.find((n) => n.collapse)!
    const wfYs = l.nodes.filter((n) => n.kind === 'Workflow').map((n) => n.y)
    expect(l.nodes.filter((n) => n.kind === 'Workflow')).toHaveLength(8)
    expect(pill.y).toBeGreaterThan(Math.max(...wfYs))
    expect(connGroups(l).map((f) => f.key)).toEqual(['sib:wt:Workflow'])
  })

  it('keeps ONE pill when a mixed leaf/non-leaf sibling fold is expanded (no leaf-grid re-fold)', () => {
    // Regression: when expanded, the leaf fold used the same key and added a second pill for the
    // Workflows without a Pod.
    const wt: KNode = { id: 'wt', kind: 'WorkflowTemplate', name: 'reproject', health: 'Healthy' }
    const wfs: KNode[] = []
    const extra: KNode[] = []
    const e: KEdge[] = []
    for (let i = 0; i < 20; i++) {
      const id = `wf${String(i).padStart(2, '0')}`
      wfs.push({ id, kind: 'Workflow', name: `wf-${String(i).padStart(2, '0')}`, health: 'Healthy' })
      e.push({ from: 'wt', to: id, type: 'refers' })
    }
    // The only Workflow with a Pod, which sends the group to foldSiblingSubtrees.
    extra.push({ id: 'wf00-pod', kind: 'Pod', name: 'wf00-pod', health: 'Healthy' })
    e.push({ from: 'wf00', to: 'wf00-pod', type: 'ownerReference' })

    const key = 'sib:wt:Workflow'
    for (const [label, exp] of [['collapsed', new Set<string>()], ['expanded', new Set([key])]] as const) {
      const l = layoutGraph([wt, ...wfs, ...extra], e, exp)
      const pills = l.nodes.filter((n) => n.collapse)
      expect(pills, `${label}: exactly one pill`).toHaveLength(1)
      expect(pills[0].collapse!.key).toBe(key)
      expect(new Set(connGroups(l).map((f) => f.key))).toEqual(new Set([key]))
    }
    const expanded = layoutGraph([wt, ...wfs, ...extra], e, new Set([key]))
    expect(expanded.nodes.filter((n) => n.kind === 'Workflow')).toHaveLength(20)
    expect(expanded.nodes.find((n) => n.collapse)!.collapse!.expanded).toBe(true)
  })

  it('folds a same-kind group shared by TWO parents ONCE, not one dead pill per parent', () => {
    // Regression: each parent made its own pill for the same NodeClaims, so expanding one left them
    // hidden by the other.
    const np: KNode = { id: 'np', kind: 'NodePool', name: 'default', health: 'Healthy' }
    const nc: KNode = { id: 'nc', kind: 'EC2NodeClass', name: 'default', health: 'Healthy' }
    const claims: KNode[] = []
    const nodes: KNode[] = []
    const e: KEdge[] = []
    for (let i = 0; i < 9; i++) {
      const id = `claim${i}`
      claims.push({ id, kind: 'NodeClaim', name: `claim-${String(i).padStart(2, '0')}`, health: 'Healthy' })
      nodes.push({ id: `node${i}`, kind: 'Node', name: `node-${i}`, health: 'Healthy' })
      e.push({ from: 'np', to: id, type: 'refers' }) // first parent in the edge order, so it owns the pill
      e.push({ from: id, to: `node${i}`, type: 'ownerReference' }) // makes each claim a non-leaf
    }
    // The claims' shallowest parent is nc, but the pill belongs to np. Grouping by parent put the
    // pill at the bottom of the column.
    e.push({ from: 'nc', to: 'np', type: 'refers' })
    for (let i = 0; i < 9; i++) e.push({ from: 'nc', to: `claim${i}`, type: 'refers' })
    const l = layoutGraph([np, nc, ...claims, ...nodes], e)

    const pills = l.nodes.filter((n) => n.collapse)
    expect(pills).toHaveLength(1)
    expect(connGroups(l).map((f) => f.key)).toEqual(['sib:np:NodeClaim'])
    const visibleClaims = l.nodes.filter((n) => n.kind === 'NodeClaim')
    expect(visibleClaims).toHaveLength(COLLAPSE_VISIBLE)
    expect(pills[0].collapse!.hidden).toHaveLength(6)

    const headCard = visibleClaims.find((n) => n.name === 'claim-00')!
    const tailCards = visibleClaims.filter((n) => n.name !== 'claim-00').sort((a, b) => a.y - b.y)
    expect(headCard.y).toBeLessThan(pills[0].y)
    expect(pills[0].y).toBeLessThan(tailCards[0].y)
    expect(new Set(visibleClaims.concat(pills[0]).map((n) => Math.round(n.x))).size).toBe(1)

    const expanded = layoutGraph([np, nc, ...claims, ...nodes], e, new Set([pills[0].collapse!.key]))
    expect(expanded.nodes.filter((n) => n.kind === 'NodeClaim')).toHaveLength(9)
    expect(expanded.nodes.filter((n) => n.collapse)).toHaveLength(1)
  })

  it('counts a sibling that two parents share in only one pill', () => {
    const parents: KNode[] = ['a', 'b'].map((id) => ({ id, kind: 'NodePool', name: id, health: 'Healthy' }))
    const claims: KNode[] = Array.from({ length: 15 }, (_, i) => ({ id: `c${i}`, kind: 'NodeClaim', name: `claim-${String(i).padStart(2, '0')}`, health: 'Healthy' }))
    const hosts: KNode[] = claims.map((c) => ({ id: `n-${c.id}`, kind: 'Node', name: `node-${c.id}`, health: 'Healthy' }))
    const e: KEdge[] = [
      ...claims.slice(0, 9).map((c): KEdge => ({ from: 'a', to: c.id, type: 'refers' })),
      ...claims.slice(5).map((c): KEdge => ({ from: 'b', to: c.id, type: 'refers' })),
      ...claims.map((c): KEdge => ({ from: c.id, to: `n-${c.id}`, type: 'ownerReference' })),
    ]
    const l = layoutGraph([...parents, ...claims, ...hosts], e)
    const shown = l.nodes.filter((n) => n.kind === 'NodeClaim').map((n) => n.id)
    const hidden = l.nodes.flatMap((n) => n.collapse?.hidden.map((h) => h.id) ?? [])
    expect([...shown, ...hidden].sort()).toEqual(claims.map((c) => c.id).sort())
  })

  it('keeps a resource that a visible card still uses when its other users fold', () => {
    const sts: KNode = { id: 'sts', kind: 'StatefulSet', name: 'web', health: 'Healthy' }
    const cm: KNode = { id: 'cm', kind: 'ConfigMap', name: 'web-config', health: 'Healthy' }
    const pods: KNode[] = Array.from({ length: 6 }, (_, i) => ({ id: `p${i}`, kind: 'Pod', name: `web-${i}`, health: 'Healthy' }))
    const claims: KNode[] = pods.map((_, i) => ({ id: `pvc${i}`, kind: 'PersistentVolumeClaim', name: `data-web-${i}`, health: 'Healthy' }))
    const e: KEdge[] = pods.flatMap((p, i) => [
      { from: 'sts', to: p.id, type: 'ownerReference' as const },
      { from: p.id, to: 'cm', type: 'mounts' as const },
      { from: p.id, to: `pvc${i}`, type: 'mounts' as const },
    ])
    const l = layoutGraphWithOrphans([sts, cm, ...pods, ...claims], [], e)
    const pill = l.nodes.find((n) => n.collapse)!.collapse!
    const visiblePods = l.nodes.filter((n) => n.kind === 'Pod').map((n) => n.id)
    expect(visiblePods).toHaveLength(COLLAPSE_VISIBLE)
    expect(l.edges.filter((x) => x.to === 'cm').map((x) => x.from).sort()).toEqual(visiblePods.sort())
    expect(pill.hiddenDescendants!.map((n) => n.id).sort()).toEqual(['pvc1', 'pvc2', 'pvc3'])
  })

  // The server does not order edges by depth, so a child's own fold can be met before its parent's.
  it.each(['parent-first', 'child-first'])('draws no pill for a fold inside a hidden sibling (%s edges)', (order) => {
    const owner: KNode = { id: 'owner', kind: 'Application', name: 'shop', health: 'Healthy' }
    const deps: KNode[] = Array.from({ length: 6 }, (_, i) => ({ id: `d${i}`, kind: 'Deployment', name: `web-${i}`, health: 'Healthy' }))
    const rss: KNode[] = deps.flatMap((d) =>
      Array.from({ length: 6 }, (_, i) => ({ id: `${d.id}-rs${i}`, kind: 'ReplicaSet', name: `${d.name}-${i}`, health: 'Healthy' as const })),
    )
    const pods: KNode[] = deps.map((d) => ({ id: `${d.id}-pod`, kind: 'Pod', name: `${d.name}-0-x`, health: 'Healthy' }))
    const e: KEdge[] = [
      ...deps.map((d) => ({ from: 'owner', to: d.id, type: 'ownerReference' as const })),
      ...rss.map((r) => ({ from: r.id.split('-')[0], to: r.id, type: 'ownerReference' as const })),
      ...deps.map((d) => ({ from: `${d.id}-rs0`, to: `${d.id}-pod`, type: 'ownerReference' as const })),
    ]
    const l = layoutGraphWithOrphans([owner, ...deps, ...rss, ...pods], [], order === 'parent-first' ? e : e.toReversed())
    const pills = l.nodes.filter((n) => n.collapse)
    expect(pills).toHaveLength(1 + COLLAPSE_VISIBLE) // one for the Deployments and one per visible Deployment
    for (const p of pills) expect(l.edges.some((x) => x.to === p.id)).toBe(true)
  })

  it('does NOT fold a fan-IN hub: its many parents stay aligned in the leftmost depth column', () => {
    const secret: KNode = { id: 'sec', kind: 'Secret', name: 'shared', health: 'Healthy' }
    const pods = Array.from({ length: 12 }, (_, i) => ({ id: `p${i}`, kind: 'Pod', name: `pod-${i}`, health: 'Healthy' as const }))
    const e: KEdge[] = pods.map((p) => ({ from: p.id, to: 'sec', type: 'mounts' as const }))
    const l = layoutGraph([secret, ...pods], e)
    expect(l.nodes.filter((n) => n.collapse)).toHaveLength(0)
    expect(l.nodes.filter((n) => n.kind === 'Pod')).toHaveLength(12)
    expect(connGroups(l)).toHaveLength(0)
    const podX = new Set(l.nodes.filter((n) => n.kind === 'Pod').map((n) => Math.round(n.x)))
    expect(podX.size).toBe(1)
    expect([...podX][0]).toBeLessThan(l.nodes.find((n) => n.id === 'sec')!.x)
  })

  it('orders a non-collapsing sibling group top-to-bottom by natural name in LR (StatefulSet pods)', () => {
    // Scrambled input, so that the order cannot come from it. Three Pods are below the fold
    // threshold.
    const sts: KNode = { id: 'sts', kind: 'StatefulSet', name: 'web', health: 'Healthy' }
    const p = (i: number): KNode => ({ id: `web-${i}`, kind: 'Pod', name: `web-${i}`, health: 'Healthy' })
    const podsIn = [p(2), p(0), p(1)]
    const e: KEdge[] = [
      { from: 'sts', to: 'web-1', type: 'ownerReference' },
      { from: 'sts', to: 'web-2', type: 'ownerReference' },
      { from: 'sts', to: 'web-0', type: 'ownerReference' },
    ]
    const l = layoutGraph([sts, ...podsIn], e)
    const y = (id: string) => l.nodes.find((n) => n.id === id)!.y
    expect(y('web-0')).toBeLessThan(y('web-1'))
    expect(y('web-1')).toBeLessThan(y('web-2'))
  })

  it('centres a small child group on its parent in LR, even when the parent column is re-packed', () => {
    // The Secrets push the parent away from its Dagre position. The Pods must follow it.
    const sts: KNode = { id: 'sts', kind: 'StatefulSet', name: 'es', health: 'Healthy' }
    const owner: KNode = { id: 'es', kind: 'Elasticsearch', name: 'es', health: 'Healthy' }
    const pods: KNode[] = [0, 1, 2].map((i) => ({ id: `es-${i}`, kind: 'Pod', name: `es-${i}`, health: 'Healthy' }))
    const secrets: KNode[] = Array.from({ length: 6 }, (_, i) => ({ id: `sec-${i}`, kind: 'Secret', name: `sec-${i}`, health: 'Healthy' }))
    const e: KEdge[] = [
      { from: 'es', to: 'sts', type: 'ownerReference' },
      ...pods.map((p): KEdge => ({ from: 'sts', to: p.id, type: 'ownerReference' })),
      ...secrets.map((s): KEdge => ({ from: 'es', to: s.id, type: 'ownerReference' })),
    ]
    const l = layoutGraph([owner, sts, ...pods, ...secrets], e)
    const y = (id: string) => l.nodes.find((n) => n.id === id)!.y
    const podMid = (y('es-0') + y('es-2')) / 2
    expect(Math.abs(podMid - y('sts'))).toBeLessThan(NODE_HEIGHT)
  })

  it('straddles a parent with its many children in LR rather than hanging them below it', () => {
    const owner: KNode = { id: 'es', kind: 'Elasticsearch', name: 'es', health: 'Healthy' }
    const kids: KNode[] = Array.from({ length: 8 }, (_, i) => ({ id: `c-${i}`, kind: i % 2 ? 'ConfigMap' : 'Service', name: `c-${i}`, health: 'Healthy' }))
    const e: KEdge[] = kids.map((k): KEdge => ({ from: 'es', to: k.id, type: 'ownerReference' }))
    const l = layoutGraph([owner, ...kids], e)
    const y = (id: string) => l.nodes.find((n) => n.id === id)!.y
    const ys = kids.map((k) => y(k.id))
    const mid = (Math.min(...ys) + Math.max(...ys)) / 2
    expect(Math.abs(mid - y('es'))).toBeLessThan(NODE_HEIGHT)
    expect(Math.min(...ys)).toBeLessThan(y('es'))
    expect(Math.max(...ys)).toBeGreaterThan(y('es'))
  })

  it('separates two same-kind sibling leaf blocks (different parents) by more than the in-block gap', () => {
    // Two CronWorkflows of one template, each with its own block of Workflows.
    const tmpl: KNode = { id: 'wt', kind: 'WorkflowTemplate', name: 'wt', health: 'Healthy' }
    const crons: KNode[] = ['a', 'b'].map((s) => ({ id: `c-${s}`, kind: 'CronWorkflow', name: `cron-${s}`, health: 'Healthy' }))
    const wfs: KNode[] = []
    const e: KEdge[] = crons.map((c): KEdge => ({ from: 'wt', to: c.id, type: 'ownerReference' }))
    for (const c of crons) {
      for (let i = 0; i < 6; i++) {
        const id = `${c.id}-wf-${i}`
        wfs.push({ id, kind: 'Workflow', name: `${c.name}-wf-${i}`, health: 'Healthy' })
        e.push({ from: c.id, to: id, type: 'ownerReference' })
      }
    }
    const l = layoutGraph([tmpl, ...crons, ...wfs], e)
    const ext = (prefix: string) => {
      const cards = l.nodes.filter((n) => n.id.startsWith(prefix))
      return { top: Math.min(...cards.map((n) => n.y - NODE_HEIGHT / 2)), bot: Math.max(...cards.map((n) => n.y + NODE_HEIGHT / 2)) }
    }
    const a = ext('c-a-wf')
    const b = ext('c-b-wf')
    const [upper, lower] = a.bot <= b.top ? [a, b] : [b, a]
    expect(lower.top).toBeGreaterThan(upper.bot)
    expect(lower.top - upper.bot).toBeGreaterThan(18) // COL_V_GAP
  })

  it('lays parents left of their children in LR (Ownership view orientation)', () => {
    const l = layoutGraph(nodes, edges)
    const x = (id: string) => l.nodes.find((n) => n.id === id)!.x
    expect(x('dep')).toBeLessThan(x('rs'))
    expect(x('rs')).toBeLessThan(x('p1'))
    expect(x('rs')).toBeLessThan(x('p2'))
  })

  it('collapses a high-fanout hub in LR, placing the visible cards + pill to the right', () => {
    const rs: KNode = { id: 'rs', kind: 'ReplicaSet', name: 'web-x', health: 'Healthy' }
    const pods: KNode[] = []
    const e: KEdge[] = []
    for (let i = 0; i < 24; i++) {
      pods.push({ id: `p${i}`, kind: 'Pod', name: `web-x-${i}`, health: 'Healthy' })
      e.push({ from: 'rs', to: `p${i}`, type: 'ownerReference' })
    }
    const l = layoutGraph([rs, ...pods], e)
    expect(l.nodes).toHaveLength(1 + COLLAPSE_VISIBLE + 1) // ReplicaSet, visible Pods, and the pill
    const pill = l.nodes.find((n) => n.collapse)!
    expect(pill.collapse!.hidden).toHaveLength(24 - COLLAPSE_VISIBLE)
    expect(l.edges.some((x) => x.from === 'rs' && x.to === pill.id && x.type === 'ownerReference')).toBe(true)
    expect(l.height).toBeLessThan(NODE_HEIGHT * 12)
    const rsx = l.nodes.find((n) => n.id === 'rs')!.x
    expect(l.nodes.filter((n) => n.id !== 'rs').every((n) => n.x > rsx)).toBe(true)
    const seen = new Set(l.nodes.map((n) => `${Math.round(n.x)},${Math.round(n.y)}`))
    expect(seen.size).toBe(l.nodes.length)
  })

  it('wraps a high-fanout hub whose leaves have a SECOND parent (argocd Application case)', () => {
    // Each Application has two parents: an ApplicationSet (ownerReference) and an AppProject
    // (refers).
    const appset: KNode = { id: 'appset', kind: 'ApplicationSet', name: 'apps', health: 'Healthy' }
    const proj: KNode = { id: 'proj', kind: 'AppProject', name: 'default', health: 'Healthy' }
    const apps = Array.from({ length: 12 }, (_, i) => ({ id: `app${i}`, kind: 'Application', name: `app-${i}`, health: 'Healthy' as const }))
    const e: KEdge[] = [
      ...apps.map((a) => ({ from: 'appset', to: a.id, type: 'ownerReference' as const })),
      ...apps.map((a) => ({ from: 'proj', to: a.id, type: 'refers' as const })),
    ]
    const l = layoutGraph([appset, proj, ...apps], e)
    const pill = l.nodes.find((n) => n.collapse)
    expect(pill).toBeTruthy()
    expect(pill!.collapse!.hidden).toHaveLength(12 - COLLAPSE_VISIBLE)
    expect(l.nodes.filter((n) => n.kind === 'Application')).toHaveLength(COLLAPSE_VISIBLE)
    expect(l.edges.some((x) => x.from === 'appset' && x.to === pill!.id)).toBe(true)
    expect(l.nodes.some((n) => n.id === 'proj')).toBe(true)
  })

  it('keeps a hub’s degree-1 parent to its left so ownerReference flows left→right', () => {
    // Regression: the ReplicaSet was leftmost, with its Deployment beside it.
    const dep: KNode = { id: 'dep', kind: 'Deployment', name: 'web', health: 'Healthy' }
    const rs: KNode = { id: 'rs', kind: 'ReplicaSet', name: 'web-x', health: 'Healthy' }
    const pods = Array.from({ length: 12 }, (_, i) => ({ id: `p${i}`, kind: 'Pod', name: `web-x-${i}`, health: 'Healthy' as const }))
    const e: KEdge[] = [
      { from: 'dep', to: 'rs', type: 'ownerReference' },
      ...pods.map((p) => ({ from: 'rs', to: p.id, type: 'ownerReference' as const })),
    ]
    const l = layoutGraph([dep, rs, ...pods], e)
    const x = (id: string) => l.nodes.find((n) => n.id === id)!.x
    expect(l.nodes.find((n) => n.id === 'dep')).toBeTruthy()
    expect(x('dep')).toBeLessThan(x('rs'))
    expect(l.nodes.filter((n) => n.kind === 'Pod' && !n.collapse).every((p) => p.x > x('rs'))).toBe(true)
    const depEdge = l.edges.find((ed) => ed.from === 'dep' && ed.to === 'rs')!
    expect(depEdge.points[0].x).toBeLessThan(depEdge.points[depEdge.points.length - 1].x)
  })

  it('folds a crowded same-kind set of unconnected (orphan) nodes into one block', () => {
    const dep: KNode = { id: 'dep', kind: 'Deployment', name: 'web', health: 'Healthy' }
    const pod: KNode = { id: 'pod', kind: 'Pod', name: 'web-x', health: 'Healthy' }
    const cms = Array.from({ length: 9 }, (_, i) => ({ id: `cm${i}`, kind: 'ConfigMap', name: `cfg-${i}`, health: 'Healthy' as const }))
    const secrets = Array.from({ length: 2 }, (_, i) => ({ id: `s${i}`, kind: 'Secret', name: `sec-${i}`, health: 'Healthy' as const }))
    const e: KEdge[] = [{ from: 'dep', to: 'pod', type: 'ownerReference' }]
    const l = layoutGraph([dep, pod, ...cms, ...secrets], e)
    const cmCards = l.nodes.filter((n) => n.kind === 'ConfigMap')
    expect(cmCards).toHaveLength(COLLAPSE_VISIBLE)
    const pill = l.nodes.find((n) => n.collapse?.groupKind === 'ConfigMap')!
    expect(pill.collapse!.hidden).toHaveLength(9 - COLLAPSE_VISIBLE)
    expect(cmCards.every((n) => n.collapseGroup === 'orphan:ConfigMap')).toBe(true)
    expect(l.nodes.filter((n) => n.kind === 'Secret')).toHaveLength(2)
    expect(l.nodes.some((n) => n.collapse?.groupKind === 'Secret')).toBe(false)
  })

  // One test per fold path: hub leaves, sibling subtrees, orphan blocks.
  it('floats a health-filter match into a folded hub leaf grid (triage representatives)', () => {
    const hub: KNode = { id: 'owner', kind: 'ReplicaSet', name: 'r1', health: 'Healthy' }
    const pods: KNode[] = Array.from({ length: 20 }, (_, i) => ({
      id: `p${i}`, kind: 'Pod', name: `pod-${i}`, health: i === 7 ? ('Degraded' as const) : ('Healthy' as const),
    }))
    const e: KEdge[] = pods.map((p) => ({ from: 'owner', to: p.id, type: 'ownerReference' as const }))
    const plain = layoutGraph([hub, ...pods], e)
    expect(plain.nodes.some((n) => n.id === 'p7')).toBe(false)
    const l = layoutGraph([hub, ...pods], e, new Set(), (n) => n.health === 'Degraded')
    expect(l.nodes.some((n) => n.id === 'p7')).toBe(true)
    expect(l.nodes.filter((n) => n.kind === 'Pod')).toHaveLength(COLLAPSE_VISIBLE)
    expect(l.nodes.find((n) => n.collapse)!.collapse!.hidden).toHaveLength(20 - COLLAPSE_VISIBLE)
  })

  it('floats a health-filter match into a folded sibling-subtree group, keeping its subtree', () => {
    // wf-3 is in the middle, so without the filter it folds.
    const tmpl: KNode = { id: 'tmpl', kind: 'WorkflowTemplate', name: 'build', health: 'Healthy' }
    const wfs: KNode[] = []
    const pods: KNode[] = []
    const e: KEdge[] = []
    for (let i = 0; i < 6; i++) {
      const id = `wf${i}`
      wfs.push({ id, kind: 'Workflow', name: `wf-${i}`, health: i === 3 ? 'Degraded' : 'Healthy' })
      e.push({ from: 'tmpl', to: id, type: 'refers' })
      if (i % 3 === 0) {
        pods.push({ id: `${id}-pod`, kind: 'Pod', name: `${id}-pod`, health: 'Healthy' })
        e.push({ from: id, to: `${id}-pod`, type: 'ownerReference' })
      }
    }
    const l = layoutGraph([tmpl, ...wfs, ...pods], e, new Set(), (n) => n.health === 'Degraded')
    const drawnWfs = l.nodes.filter((n) => n.kind === 'Workflow').map((n) => n.id)
    expect(drawnWfs).toContain('wf3')
    expect(drawnWfs).toHaveLength(COLLAPSE_VISIBLE)
    expect(l.nodes.some((n) => n.id === 'wf3-pod')).toBe(true)
    expect(l.nodes.find((n) => n.collapse)!.collapse!.hidden).toHaveLength(6 - COLLAPSE_VISIBLE)
  })

  it('floats a health-filter match into a folded orphan block', () => {
    const cms = Array.from({ length: 9 }, (_, i) => ({
      id: `cm${i}`, kind: 'ConfigMap', name: `cfg-${i}`, health: i === 4 ? ('Degraded' as const) : ('Healthy' as const),
    }))
    const plain = layoutGraph(cms, [])
    expect(plain.nodes.some((n) => n.id === 'cm4')).toBe(false)
    const l = layoutGraph(cms, [], new Set(), (n) => n.health === 'Degraded')
    expect(l.nodes.some((n) => n.id === 'cm4')).toBe(true)
    expect(l.nodes.filter((n) => n.kind === 'ConfigMap')).toHaveLength(COLLAPSE_VISIBLE)
    expect(l.nodes.find((n) => n.collapse)!.collapse!.hidden).toHaveLength(9 - COLLAPSE_VISIBLE)
  })

  it('routes LR edges orthogonally: parent right edge → child left edge, axis-aligned segments', () => {
    const dep: KNode = { id: 'dep', kind: 'Deployment', name: 'web', health: 'Healthy' }
    const rs: KNode = { id: 'rs', kind: 'ReplicaSet', name: 'web-x', health: 'Healthy' }
    const pods: KNode[] = [
      { id: 'p0', kind: 'Pod', name: 'web-x-0', health: 'Healthy' },
      { id: 'p1', kind: 'Pod', name: 'web-x-1', health: 'Healthy' },
    ]
    const e: KEdge[] = [
      { from: 'dep', to: 'rs', type: 'ownerReference' },
      ...pods.map((p) => ({ from: 'rs', to: p.id, type: 'ownerReference' as const })),
    ]
    const l = layoutGraph([dep, rs, ...pods], e)
    const box = (id: string) => l.nodes.find((n) => n.id === id)!
    for (const ed of l.edges) {
      const src = box(ed.from), dst = box(ed.to)
      const pts = ed.points
      expect(pts[0].x).toBeCloseTo(src.x + src.width / 2, 3)
      expect(pts[0].y).toBeCloseTo(src.y, 3)
      expect(pts[pts.length - 1].x).toBeCloseTo(dst.x - dst.width / 2, 3)
      expect(pts[pts.length - 1].y).toBeCloseTo(dst.y, 3)
      for (let i = 1; i < pts.length; i++) {
        const horizontal = Math.abs(pts[i].y - pts[i - 1].y) < 1e-6
        const vertical = Math.abs(pts[i].x - pts[i - 1].x) < 1e-6
        expect(horizontal || vertical).toBe(true)
      }
    }
  })

  it('seats a hub’s wrapped children the same depth-gap from the parent as an ungrouped child', () => {
    // Regression: a wrapped group sat closer to its parent than a single child does.
    const soloParent: KNode = { id: 'sp', kind: 'Service', name: 'solo', health: 'Healthy' }
    const soloChild: KNode = { id: 'sc', kind: 'Pod', name: 'solo-pod', health: 'Healthy' }
    const hub: KNode = { id: 'hub', kind: 'Service', name: 'hub', health: 'Healthy' }
    const leaves: KNode[] = Array.from({ length: 6 }, (_, i) => ({ id: `l${i}`, kind: 'Pod', name: `hub-pod-${i}`, health: 'Healthy' }))
    const edges: KEdge[] = [
      { from: 'sp', to: 'sc', type: 'selects' },
      ...leaves.map((l) => ({ from: 'hub', to: l.id, type: 'selects' as const })),
    ]
    const l = layoutGraph([soloParent, soloChild, hub, ...leaves], edges)
    const box = (id: string) => l.nodes.find((n) => n.id === id)!
    const rightOf = (b: { x: number; width: number }) => b.x + b.width / 2
    const leftOf = (b: { x: number; width: number }) => b.x - b.width / 2

    const soloGap = leftOf(box('sc')) - rightOf(box('sp'))
    const wrapped = l.nodes.filter((n) => n.kind === 'Pod' && n.name.startsWith('hub-pod'))
    expect(wrapped).toHaveLength(COLLAPSE_VISIBLE)
    const hubGap = leftOf(wrapped[0]) - rightOf(box('hub'))
    expect(wrapped.every((n) => Math.abs(leftOf(n) - leftOf(wrapped[0])) < 0.5)).toBe(true)
    expect(hubGap).toBeCloseTo(soloGap, 0)
    expect(hubGap).toBeGreaterThan(60)
  })

  it('aligns nodes into depth columns: same graph-depth ⇒ same x, even with shared/fan-in children', () => {
    // Depths: Pods 0, Secret and PVC 1, PV 2.
    const podA: KNode = { id: 'pa', kind: 'Pod', name: 'pod-a', health: 'Healthy' }
    const podB: KNode = { id: 'pb', kind: 'Pod', name: 'pod-b', health: 'Healthy' }
    const secret: KNode = { id: 'se', kind: 'Secret', name: 'shared', health: 'Healthy' }
    const pvc: KNode = { id: 'pvc', kind: 'PersistentVolumeClaim', name: 'data', health: 'Healthy' }
    const pv: KNode = { id: 'pv', kind: 'PersistentVolume', name: 'vol', health: 'Healthy' }
    const edges: KEdge[] = [
      { from: 'pa', to: 'se', type: 'mounts' },
      { from: 'pb', to: 'se', type: 'mounts' },
      { from: 'pa', to: 'pvc', type: 'mounts' },
      { from: 'pvc', to: 'pv', type: 'mounts' },
    ]
    const l = layoutGraph([podA, podB, secret, pvc, pv], edges)
    const x = (id: string) => l.nodes.find((n) => n.id === id)!.x
    expect(x('pa')).toBeCloseTo(x('pb'), 3)
    expect(x('se')).toBeCloseTo(x('pvc'), 3)
    expect(x('pa')).toBeLessThan(x('se'))
    expect(x('pvc')).toBeLessThan(x('pv'))
    expect(new Set(l.nodes.map((n) => Math.round(n.x))).size).toBe(3)
  })

  it('centres a multi-referenced group on the mean of ALL its referrers (Ownership + Network)', () => {
    const ns: KNode[] = [
      { id: 'dep', kind: 'Deployment', name: 'web', health: 'Healthy' },
      { id: 'rs1', kind: 'ReplicaSet', name: 'web-x', health: 'Healthy' },
      { id: 'ing', kind: 'Ingress', name: 'web', health: 'Healthy' },
      { id: 'a-svc', kind: 'Service', name: 'web', health: 'Healthy' },
      { id: 'p1', kind: 'Pod', name: 'web-x-1', health: 'Healthy' },
      { id: 'p2', kind: 'Pod', name: 'web-x-2', health: 'Healthy' },
    ]
    const e: KEdge[] = [
      { from: 'dep', to: 'rs1', type: 'ownerReference' },
      { from: 'rs1', to: 'p1', type: 'ownerReference' },
      { from: 'rs1', to: 'p2', type: 'ownerReference' },
      { from: 'ing', to: 'a-svc', type: 'routes' },
      { from: 'a-svc', to: 'p1', type: 'selects' },
      { from: 'a-svc', to: 'p2', type: 'selects' },
    ]
    const l = layoutGraph(ns, e)
    const y = (id: string) => l.nodes.find((n) => n.id === id)!.y
    // The two parents must be on different rows, or the next check proves nothing.
    expect(Math.abs(y('rs1') - y('a-svc'))).toBeGreaterThan(NODE_HEIGHT)
    const podMid = (y('p1') + y('p2')) / 2
    expect(Math.abs(podMid - (y('rs1') + y('a-svc')) / 2)).toBeLessThan(NODE_HEIGHT / 2)
  })

  it('groups pods under their owner, not a tied referrer with a smaller id', () => {
    // Regression: with parents at the same depth the smaller id won, and ids are random UIDs. The
    // Service id sorts first here.
    const ns: KNode[] = [
      { id: 'dep', kind: 'Deployment', name: 'web', health: 'Healthy' },
      { id: 'z-rs', kind: 'ReplicaSet', name: 'web-x', health: 'Healthy' },
      { id: 'ing', kind: 'Ingress', name: 'web', health: 'Healthy' },
      { id: 'a-svc', kind: 'Service', name: 'web', health: 'Healthy' },
      { id: 'p1', kind: 'Pod', name: 'web-x-1', health: 'Healthy' },
      { id: 'p2', kind: 'Pod', name: 'web-x-2', health: 'Healthy' },
      { id: 'p3', kind: 'Pod', name: 'web-x-3', health: 'Healthy' },
    ]
    const e: KEdge[] = [
      { from: 'dep', to: 'z-rs', type: 'ownerReference' },
      { from: 'ing', to: 'a-svc', type: 'routes' },
      ...['p1', 'p2', 'p3'].flatMap((p): KEdge[] => [
        { from: 'z-rs', to: p, type: 'ownerReference' },
        { from: 'a-svc', to: p, type: 'selects' },
      ]),
    ]
    const l = layoutGraph(ns, e)
    const pods = l.nodes.filter((n) => n.kind === 'Pod').sort((a, b) => a.y - b.y)
    expect(pods.map((p) => p.name)).toEqual(['web-x-1', 'web-x-2', 'web-x-3'])
    for (let i = 1; i < pods.length; i++) {
      expect(pods[i].y - pods[i - 1].y).toBeLessThanOrEqual(NODE_HEIGHT + 18 + 0.5) // COL_V_GAP
    }
  })

  it('centres a shared fan-in target on the mean of the nodes referencing it (Volumes)', () => {
    const ns: KNode[] = [
      { id: 'pa', kind: 'Pod', name: 'pod-a', health: 'Healthy' },
      { id: 'pb', kind: 'Pod', name: 'pod-b', health: 'Healthy' },
      { id: 'pc', kind: 'Pod', name: 'pod-c', health: 'Healthy' },
      { id: 'se', kind: 'Secret', name: 'shared', health: 'Healthy' },
    ]
    const e: KEdge[] = [
      { from: 'pa', to: 'se', type: 'mounts' },
      { from: 'pb', to: 'se', type: 'mounts' },
      { from: 'pc', to: 'se', type: 'mounts' },
    ]
    const l = layoutGraph(ns, e)
    const y = (id: string) => l.nodes.find((n) => n.id === id)!.y
    const mean = (y('pa') + y('pb') + y('pc')) / 3
    expect(Math.abs(y('se') - mean)).toBeLessThan(NODE_HEIGHT / 2)
  })
})

describe('layoutGraphByKind', () => {
  const allKindsNodes: KNode[] = [
    { id: 'dep1', kind: 'Deployment', name: 'web', health: 'Healthy' },
    { id: 'dep2', kind: 'Deployment', name: 'api', health: 'Healthy' },
    { id: 'svc1', kind: 'Service', name: 'web', health: 'Healthy' },
    { id: 'svc2', kind: 'Service', name: 'api', health: 'Healthy' },
    { id: 'pod1', kind: 'Pod', name: 'web-1', health: 'Healthy' },
    { id: 'pod2', kind: 'Pod', name: 'web-2', health: 'Progressing' },
    { id: 'pod3', kind: 'Pod', name: 'api-1', health: 'Healthy' },
  ]

  it('groups nodes into one box per kind and positions every node', () => {
    const l = layoutGraphByKind(allKindsNodes)
    expect(l.nodes).toHaveLength(allKindsNodes.length)
    for (const n of l.nodes) {
      expect(Number.isFinite(n.x)).toBe(true)
      expect(Number.isFinite(n.y)).toBe(true)
      expect(n.width).toBe(NODE_WIDTH)
      expect(n.height).toBe(NODE_HEIGHT)
    }
    const groups = kindGroups(l)
    expect(groups.map((g) => g.kind)).toEqual(['Deployment', 'Pod', 'Service'])
    for (const g of groups) {
      const members = l.nodes.filter((n) => n.kind === g.kind)
      for (const n of members) {
        expect(n.x - n.width / 2).toBeGreaterThanOrEqual(g.x - 0.001)
        expect(n.x + n.width / 2).toBeLessThanOrEqual(g.x + g.width + 0.001)
        expect(n.y - n.height / 2).toBeGreaterThanOrEqual(g.y - 0.001)
        expect(n.y + n.height / 2).toBeLessThanOrEqual(g.y + g.height + 0.001)
      }
    }
  })

  it('handles an empty graph', () => {
    const l = layoutGraphByKind([])
    expect(l.nodes).toEqual([])
    expect(l.edges).toEqual([])
  })

  it('shelf-packs the kind boxes into a grid, not one tall column', () => {
    const many: KNode[] = Array.from({ length: 9 }, (_, i) => ({
      id: `n${i}`,
      kind: `Kind${String.fromCharCode(97 + i)}`,
      name: `r${i}`,
      health: 'Healthy' as const,
    }))
    const l = layoutGraphByKind(many)
    const groups = kindGroups(l)
    expect(groups).toHaveLength(9)
    const sharesRow = groups.some((a) =>
      groups.some((b) => a.kind !== b.kind && a.y < b.y + b.height && b.y < a.y + a.height && a.x !== b.x),
    )
    expect(sharesRow).toBe(true)
    expect(l.width).toBeGreaterThan(NODE_WIDTH * 2)
  })
})

describe('same-kind collapse (+N more)', () => {
  const pods = (n: number): KNode[] =>
    Array.from({ length: n }, (_, i) => ({
      id: `p${i}`,
      kind: 'Pod',
      name: `pod-${String(i).padStart(2, '0')}`,
      health: 'Healthy' as const,
      createdAt: new Date(Date.UTC(2026, 0, 1, 0, 0, i)).toISOString(),
    }))

  it('folds the MIDDLE behind one pill, keeping the first and the last two cards', () => {
    const l = layoutGraphByKind(pods(12))
    const realPods = l.nodes.filter((n) => n.kind === 'Pod' && !n.collapse)
    expect(realPods).toHaveLength(COLLAPSE_VISIBLE)
    const pill = l.nodes.find((n) => n.collapse)!
    expect(pill.collapse!.hidden.map((n) => n.id).sort()).toEqual(['p1', 'p2', 'p3', 'p4', 'p5', 'p6', 'p7', 'p8', 'p9'])
    expect(pill.collapse!.groupKind).toBe('Pod')
    expect(pill.collapse!.expanded).toBe(false)
    const visibleIds = new Set(realPods.map((n) => n.id))
    expect(visibleIds.has('p0')).toBe(true)
    expect(visibleIds.has('p10')).toBe(true)
    expect(visibleIds.has('p11')).toBe(true)
  })

  it('expanding via its key shows all nodes and keeps the pill as a "show fewer" toggle', () => {
    const l = layoutGraphByKind(pods(12), new Set(['kind:Pod']))
    expect(l.nodes.filter((n) => n.kind === 'Pod')).toHaveLength(12)
    const pill = l.nodes.find((n) => n.collapse)!
    expect(pill.collapse!.expanded).toBe(true)
    expect(pill.collapse!.hidden).toHaveLength(9)
  })

  it('does not collapse when it would hide fewer than 2 (4 pods → show all 4)', () => {
    const l = layoutGraphByKind(pods(4))
    expect(l.nodes.some((n) => n.collapse)).toBe(false)
    expect(l.nodes.filter((n) => n.kind === 'Pod')).toHaveLength(4)
  })

  it('hides the same middle set regardless of input order', () => {
    const l = layoutGraphByKind([...pods(12)].reverse())
    const pill = l.nodes.find((n) => n.collapse)!
    expect(pill.collapse!.hidden.map((n) => n.id).sort()).toEqual(['p1', 'p2', 'p3', 'p4', 'p5', 'p6', 'p7', 'p8', 'p9'])
  })

  it('orders ordinals numerically (web-10 after web-9), keeping the numeric first + last two', () => {
    const webPods: KNode[] = Array.from({ length: 12 }, (_, i) => ({
      id: `w${i}`,
      kind: 'Pod',
      name: `web-${i}`,
      health: 'Healthy' as const,
    }))
    const l = layoutGraphByKind(webPods)
    const visibleNames = l.nodes.filter((n) => n.kind === 'Pod' && !n.collapse).map((n) => n.name).sort()
    expect(visibleNames).toEqual(['web-0', 'web-10', 'web-11'])
    const pill = l.nodes.find((n) => n.collapse)!
    const hiddenNames = pill.collapse!.hidden.map((n) => n.name)
    expect(hiddenNames).toContain('web-9')
    expect(hiddenNames).not.toContain('web-10')
  })

  it('keeps head + tail in place across expand (no reshuffle), pill stays a show-fewer toggle', () => {
    // Expanding must not move the cards that are already visible.
    const collapsed = layoutGraphByKind(pods(12))
    const visibleBefore = collapsed.nodes.filter((n) => n.kind === 'Pod' && !n.collapse).map((n) => n.id).sort()
    expect(visibleBefore).toEqual(['p0', 'p10', 'p11'])
    const expanded = layoutGraphByKind(pods(12), new Set(['kind:Pod']))
    const allShown = expanded.nodes.filter((n) => n.kind === 'Pod').map((n) => n.id)
    expect(allShown).toHaveLength(12)
    expect(visibleBefore.every((id) => allShown.includes(id))).toBe(true)
    expect(expanded.nodes.find((n) => n.collapse)!.collapse!.expanded).toBe(true)
  })

  it('triage filter floats matching cards into the visible slots instead of name-ordinal head+tail', () => {
    // The three Degraded Pods are in the middle by name.
    const ps = pods(12).map((p, i) => (i >= 4 && i <= 6 ? { ...p, health: 'Degraded' as const } : p))
    const l = layoutGraphByKind(ps, new Set(), (n) => n.health === 'Degraded')
    const visible = l.nodes.filter((n) => n.kind === 'Pod' && !n.collapse)
    expect(visible.map((n) => n.id).sort()).toEqual(['p4', 'p5', 'p6'])
    const pill = l.nodes.find((n) => n.collapse)!
    expect(pill.collapse!.hidden).toHaveLength(9)
    expect(pill.collapse!.hidden.every((n) => n.health === 'Healthy')).toBe(true)
  })

  it('triage filter falls back to name-ordinal head+tail when nothing matches', () => {
    const l = layoutGraphByKind(pods(12), new Set(), (n) => n.health === 'Degraded')
    const visible = l.nodes.filter((n) => n.kind === 'Pod' && !n.collapse).map((n) => n.id).sort()
    expect(visible).toEqual(['p0', 'p10', 'p11'])
  })

  it('keeps the pill inside its kind box, with no phantom __collapse__ group', () => {
    const l = layoutGraphByKind(pods(12))
    const groups = kindGroups(l)
    expect(groups.map((g) => g.kind)).toEqual(['Pod'])
    const pill = l.nodes.find((n) => n.collapse)!
    const g = groups[0]
    expect(pill.x - pill.width / 2).toBeGreaterThanOrEqual(g.x - 0.001)
    expect(pill.x + pill.width / 2).toBeLessThanOrEqual(g.x + g.width + 0.001)
  })

  it('connectivity: expanding a sibling-set shows all leaves, keeps a show-fewer pill, drops the bundle edge', () => {
    const rs: KNode = { id: 'rs', kind: 'ReplicaSet', name: 'web', health: 'Healthy' }
    const leaves = pods(12)
    const e: KEdge[] = leaves.map((p) => ({ from: 'rs', to: p.id, type: 'ownerReference' as const }))
    const collapsed = layoutGraph([rs, ...leaves], e)
    expect(collapsed.nodes.some((n) => n.collapse && !n.collapse.expanded)).toBe(true)
    const expanded = layoutGraph([rs, ...leaves], e, new Set(['sib:rs:Pod']))
    expect(expanded.nodes.filter((n) => n.kind === 'Pod')).toHaveLength(12)
    expect(expanded.nodes.some((n) => n.collapse?.expanded)).toBe(true)
    // When expanded, each leaf has its own edge.
    expect(expanded.edges.some((x) => x.to.startsWith('__collapse__'))).toBe(false)
  })

  it('connectivity: frames a folded kind block per kind, growing on expand', () => {
    const rs: KNode = { id: 'rs', kind: 'ReplicaSet', name: 'web', health: 'Healthy' }
    const leaves = pods(12)
    const e: KEdge[] = leaves.map((p) => ({ from: 'rs', to: p.id, type: 'ownerReference' as const }))
    const frames = connGroups(layoutGraph([rs, ...leaves], e))
    expect(frames.map((f) => f.key)).toEqual(['sib:rs:Pod'])
    expect(frames[0].expanded).toBe(false)
    const expanded = connGroups(layoutGraph([rs, ...leaves], e, new Set(['sib:rs:Pod'])))
    expect(expanded[0].expanded).toBe(true)
    expect(expanded[0].height).toBeGreaterThan(frames[0].height)
  })

  it('connectivity: frames a kind only when it folds, not merely when it has ≥2 cards', () => {
    // 3 ConfigMaps are below the fold threshold, and 6 Services are above it.
    const owner: KNode = { id: 'es', kind: 'Elasticsearch', name: 'main', health: 'Healthy' }
    const cms = pods(3).map((p) => ({ ...p, id: `cm-${p.id}`, kind: 'ConfigMap', name: `cm-${p.name}` }))
    const svcs = pods(6).map((p) => ({ ...p, id: `svc-${p.id}`, kind: 'Service', name: `svc-${p.name}` }))
    const kids = [...cms, ...svcs]
    const e: KEdge[] = kids.map((n) => ({ from: 'es', to: n.id, type: 'ownerReference' as const }))
    const l = layoutGraph([owner, ...kids], e)
    expect(connGroups(l).map((f) => f.key)).toEqual(['sib:es:Service'])
    expect(l.nodes.filter((n) => n.kind === 'ConfigMap')).toHaveLength(3)
  })

  it('connectivity: a multi-kind hub groups + folds each kind independently', () => {
    const owner: KNode = { id: 'es', kind: 'Elasticsearch', name: 'main', health: 'Healthy' }
    const svcs = pods(6).map((p) => ({ ...p, id: `svc-${p.id}`, kind: 'Service', name: `svc-${p.name}` }))
    const secrets = pods(9).map((p) => ({ ...p, id: `sec-${p.id}`, kind: 'Secret', name: `sec-${p.name}` }))
    const e: KEdge[] = [...svcs, ...secrets].map((n) => ({ from: 'es', to: n.id, type: 'ownerReference' as const }))
    const l = layoutGraph([owner, ...svcs, ...secrets], e)
    const pillHidden = l.nodes.filter((n) => n.collapse).map((n) => n.collapse!.hidden.length).sort((a, b) => a - b)
    expect(pillHidden).toEqual([3, 6])
    const frames = connGroups(l).sort((a, b) => a.key.localeCompare(b.key))
    expect(frames.map((f) => f.key)).toEqual(['sib:es:Secret', 'sib:es:Service'])
    const [secF, svcF] = frames
    expect(Math.abs(secF.x - svcF.x)).toBeLessThan(1)
    const disjointY = secF.y + secF.height <= svcF.y || svcF.y + svcF.height <= secF.y
    expect(disjointY).toBe(true)
  })

  it('connectivity: all of a hub’s direct children share one depth (x), whatever their kind', () => {
    const owner: KNode = { id: 'es', kind: 'Elasticsearch', name: 'main', health: 'Healthy' }
    const svcs = pods(6).map((p) => ({ ...p, id: `svc-${p.id}`, kind: 'Service', name: `svc-${p.name}` }))
    const secrets = pods(9).map((p) => ({ ...p, id: `sec-${p.id}`, kind: 'Secret', name: `sec-${p.name}` }))
    const cms = pods(2).map((p) => ({ ...p, id: `cm-${p.id}`, kind: 'ConfigMap', name: `cm-${p.name}` }))
    const kids = [...svcs, ...secrets, ...cms]
    const e: KEdge[] = kids.map((n) => ({ from: 'es', to: n.id, type: 'ownerReference' as const }))
    const l = layoutGraph([owner, ...kids], e)
    const childXs = l.nodes.filter((n) => n.id !== 'es' && !n.collapse).map((n) => Math.round(n.x))
    expect(new Set(childXs).size).toBe(1)
    expect(childXs[0]).toBeGreaterThan(l.nodes.find((n) => n.id === 'es')!.x)
  })

  it('connectivity: a hub with no fold gets no frame', () => {
    const rs: KNode = { id: 'rs', kind: 'ReplicaSet', name: 'web', health: 'Healthy' }
    const leaves = pods(4) // below the fold threshold
    const e: KEdge[] = leaves.map((p) => ({ from: 'rs', to: p.id, type: 'ownerReference' as const }))
    expect(connGroups(layoutGraph([rs, ...leaves], e))).toHaveLength(0)
  })

  it('connectivity: two parents fold their own siblings independently', () => {
    const rsA: KNode = { id: 'rsA', kind: 'ReplicaSet', name: 'a', health: 'Healthy' }
    const rsB: KNode = { id: 'rsB', kind: 'ReplicaSet', name: 'b', health: 'Healthy' }
    const podsA = pods(12).map((p) => ({ ...p, id: `a-${p.id}` }))
    const podsB = pods(15).map((p) => ({ ...p, id: `b-${p.id}` }))
    const e: KEdge[] = [
      ...podsA.map((p) => ({ from: 'rsA', to: p.id, type: 'ownerReference' as const })),
      ...podsB.map((p) => ({ from: 'rsB', to: p.id, type: 'ownerReference' as const })),
    ]
    const l = layoutGraph([rsA, ...podsA, rsB, ...podsB], e)
    const pills = l.nodes.filter((n) => n.collapse)
    expect(pills.map((p) => p.collapse!.hidden.length).sort((a, b) => a - b)).toEqual([9, 12])
  })

})

describe('layoutGraphByCapacity (Nodes capacity view)', () => {
  const capNodes: KNode[] = [
    { id: 'n1', kind: 'Node', name: 'big', health: 'Healthy', allocatable: { cpuMilli: 8000, memBytes: 16 * 1024 ** 3 } },
    { id: 'n2', kind: 'Node', name: 'small', health: 'Healthy', allocatable: { cpuMilli: 4000, memBytes: 8 * 1024 ** 3 } },
    { id: 'pa', kind: 'Pod', name: 'a', health: 'Healthy', host: 'big', requests: { cpuMilli: 500 }, limits: { cpuMilli: 1000 } },
    { id: 'pb', kind: 'Pod', name: 'b', health: 'Healthy', host: 'big' },
    { id: 'pc', kind: 'Pod', name: 'c', health: 'Healthy', host: 'small', requests: { cpuMilli: 2000 } },
  ]
  const usage = { pa: { cpuMilli: 800 }, pc: { cpuMilli: 100 }, n1: { cpuMilli: 1200 } }

  it('sizes node tracks proportional to capacity on one global scale', () => {
    const l = layoutGraphByCapacity(capNodes, usage, 'cpu', '')
    const big = l.rows.find((r) => r.host === 'big')!
    const small = l.rows.find((r) => r.host === 'small')!
    expect(big.cap).toBe(8000)
    expect(small.cap).toBe(4000)
    expect(big.trackW).toBeCloseTo(small.trackW * 2, 0)
  })

  it('gauges the Use bar against TOTAL capacity, the Req bar against allocatable', () => {
    const nodes: KNode[] = [
      { id: 'n', kind: 'Node', name: 'h', health: 'Healthy', allocatable: { cpuMilli: 4000 }, capacityRes: { cpuMilli: 5000 } },
      { id: 'p', kind: 'Pod', name: 'p', health: 'Healthy', host: 'h', requests: { cpuMilli: 1000 } },
    ]
    const l = layoutGraphByCapacity(nodes, { n: { cpuMilli: 4500 } }, 'cpu', '')
    const row = l.rows.find((r) => r.host === 'h')!
    expect(row.cap).toBe(4000)
    expect(row.useCap).toBe(5000)
    expect(row.useTrackW).toBeCloseTo(row.trackW * 1.25, 0)
  })

  it('falls back to allocatable for the Use ceiling when capacity is unreported', () => {
    const nodes: KNode[] = [{ id: 'n', kind: 'Node', name: 'h', health: 'Healthy', allocatable: { cpuMilli: 4000 } }]
    const row = layoutGraphByCapacity(nodes, {}, 'cpu', '').rows.find((r) => r.host === 'h')!
    expect(row.useCap).toBe(4000)
    expect(row.useTrackW).toBeCloseTo(row.trackW, 0)
  })

  it('totals requests/usage and flags usage overshooting request', () => {
    const l = layoutGraphByCapacity(capNodes, usage, 'cpu', '')
    const big = l.rows.find((r) => r.host === 'big')!
    expect(big.reqTotal).toBe(500) // only pa sets a request
    expect(big.useTotal).toBe(800)
    expect(big.useSegs.find((s) => s.node.id === 'pa')!.over).toBe(true)
  })

  it('puts only request-bearing pods in the requested bar; every pod gets a usage segment', () => {
    const l = layoutGraphByCapacity(capNodes, usage, 'cpu', '')
    const big = l.rows.find((r) => r.host === 'big')!
    expect(big.reqSegs.map((s) => s.node.id)).toEqual(['pa'])
    expect(big.useSegs).toHaveLength(2)
    expect(big.useSegs.every((s) => s.width > 0)).toBe(true)
  })

  it('cluster scope (empty namespace) makes every pod an individual segment, no aggregate', () => {
    const l = layoutGraphByCapacity(capNodes, usage, 'cpu', '')
    const big = l.rows.find((r) => r.host === 'big')!
    expect(big.otherCount).toBe(0)
    expect(big.otherUseSeg).toBeUndefined()
    expect(big.useSegs).toHaveLength(2)
  })

  it('namespace scope folds other namespaces into one aggregate, keeping the node total honest', () => {
    const nsNodes: KNode[] = [
      { id: 'n', kind: 'Node', name: 'h', health: 'Healthy', allocatable: { cpuMilli: 8000 } },
      { id: 'mine', kind: 'Pod', name: 'mine', namespace: 'app', health: 'Healthy', host: 'h' },
      { id: 't1', kind: 'Pod', name: 't1', namespace: 'kube-system', health: 'Healthy', host: 'h', requests: { cpuMilli: 100 } },
      { id: 't2', kind: 'Pod', name: 't2', namespace: 'monitoring', health: 'Healthy', host: 'h' },
    ]
    const u = { mine: { cpuMilli: 300 }, t1: { cpuMilli: 400 }, t2: { cpuMilli: 300 } }
    const l = layoutGraphByCapacity(nsNodes, u, 'cpu', 'app')
    const row = l.rows[0]
    expect(row.otherCount).toBe(2)
    expect(row.useTotal).toBe(1000)
    expect(row.useSegs.reduce((s, x) => s + x.use, 0)).toBe(300)
    expect(row.useSegs.map((s) => s.node.id)).toEqual(['mine'])
    expect(row.otherUseSeg!.count).toBe(2)
    expect(row.otherUseSeg!.use).toBe(700)
    expect(row.otherReqSeg!.req).toBe(100) // only t1 sets a request
  })

  it('orders individual segments largest-first by max(use, request)', () => {
    const nodes: KNode[] = [
      { id: 'n', kind: 'Node', name: 'h', health: 'Healthy', allocatable: { cpuMilli: 8000 } },
      { id: 'sm', kind: 'Pod', name: 'sm', health: 'Healthy', host: 'h' },
      { id: 'lg', kind: 'Pod', name: 'lg', health: 'Healthy', host: 'h' },
      { id: 'md', kind: 'Pod', name: 'md', health: 'Healthy', host: 'h' },
    ]
    const row = layoutGraphByCapacity(nodes, { sm: { cpuMilli: 100 }, lg: { cpuMilli: 900 }, md: { cpuMilli: 400 } }, 'cpu', '').rows[0]
    expect(row.useSegs.map((s) => s.node.id)).toEqual(['lg', 'md', 'sm'])
  })

  it('folds many tiny healthy pods into one aggregate so the stacked length stays faithful', () => {
    // Regression: a 4px floor per Pod drew 80px for Pods that sum to about 2px.
    const tiny: KNode[] = [{ id: 'n', kind: 'Node', name: 'h', health: 'Healthy', allocatable: { cpuMilli: 8000 } }]
    const u: Record<string, { cpuMilli: number }> = { big: { cpuMilli: 500 } }
    for (let i = 0; i < 20; i++) {
      tiny.push({ id: `t${i}`, kind: 'Pod', name: `t${i}`, health: 'Healthy', host: 'h' })
      u[`t${i}`] = { cpuMilli: 1 }
    }
    tiny.push({ id: 'big', kind: 'Pod', name: 'big', health: 'Healthy', host: 'h' })
    const row = layoutGraphByCapacity(tiny, u, 'cpu', '').rows[0]
    const scale = row.trackW / row.cap!
    expect(row.useSegs.map((s) => s.node.id)).toEqual(['big'])
    expect(row.smallUseSeg!.count).toBe(20)
    expect(row.smallUseSeg!.use).toBe(20)
    expect(row.ownCount).toBe(21)
    // 6px of slack for the minimum width of the block.
    const barStart = row.useSegs[0].x
    const barEnd = row.smallUseSeg!.x + row.smallUseSeg!.width
    expect(barEnd - barStart).toBeLessThanOrEqual(row.useTotal * scale + 6)
    expect(row.smallUseSeg!.width).toBeLessThanOrEqual(8)
  })

  it('never folds an unhealthy tiny pod — a problem pod stays individually visible', () => {
    const nodes: KNode[] = [{ id: 'n', kind: 'Node', name: 'h', health: 'Healthy', allocatable: { cpuMilli: 8000 } }]
    const u: Record<string, { cpuMilli: number }> = { bad: { cpuMilli: 1 } }
    for (let i = 0; i < 5; i++) {
      nodes.push({ id: `t${i}`, kind: 'Pod', name: `t${i}`, health: 'Healthy', host: 'h' })
      u[`t${i}`] = { cpuMilli: 1 }
    }
    nodes.push({ id: 'bad', kind: 'Pod', name: 'bad', health: 'Degraded', host: 'h' })
    const row = layoutGraphByCapacity(nodes, u, 'cpu', '').rows[0]
    expect(row.useSegs.map((s) => s.node.id)).toContain('bad')
    expect(row.smallUseSeg!.count).toBe(5)
  })

  it('does not fold a lone tiny pod (nothing to aggregate) — it is floored and stays an individual segment', () => {
    const nodes: KNode[] = [
      { id: 'n', kind: 'Node', name: 'h', health: 'Healthy', allocatable: { cpuMilli: 8000 } },
      { id: 'big', kind: 'Pod', name: 'big', health: 'Healthy', host: 'h' },
      { id: 'tiny', kind: 'Pod', name: 'tiny', health: 'Healthy', host: 'h' },
    ]
    const row = layoutGraphByCapacity(nodes, { big: { cpuMilli: 500 }, tiny: { cpuMilli: 1 } }, 'cpu', '').rows[0]
    expect(row.smallUseSeg).toBeUndefined()
    expect(row.useSegs.map((s) => s.node.id).sort()).toEqual(['big', 'tiny'])
    expect(row.useSegs.every((s) => s.width > 0)).toBe(true)
  })

  it('flags overcommit when Σrequest exceeds capacity', () => {
    const over: KNode[] = [
      { id: 'n', kind: 'Node', name: 'h', health: 'Healthy', allocatable: { cpuMilli: 1000 } },
      { id: 'p', kind: 'Pod', name: 'p', health: 'Healthy', host: 'h', requests: { cpuMilli: 2000 } },
    ]
    expect(layoutGraphByCapacity(over, {}, 'cpu', '').rows[0].overcommit).toBe(true)
  })

  it('stacks the Use bar above the Req bar, both the same height', () => {
    const big = layoutGraphByCapacity(capNodes, usage, 'cpu', '').rows.find((r) => r.host === 'big')!
    expect(big.trackY).toBeLessThan(big.reqBarY)
    expect(big.useSegs.every((s) => s.height === CAP_BAR_H)).toBe(true)
    expect(big.reqSegs.every((s) => s.height === CAP_BAR_H)).toBe(true)
  })

  it('expands a node into per-pod cards with bars at the global scale', () => {
    const l = layoutGraphByCapacity(capNodes, usage, 'cpu', '', new Set(['host:big']))
    const big = l.rows.find((r) => r.host === 'big')!
    expect(big.bullets).toHaveLength(2)
    const a = big.bullets.find((b) => b.node.id === 'pa')! // use 800, request 500, limit 1000
    expect(a.width).toBeCloseTo(1000 * l.scale, 5)
    expect(a.x).toBe(big.x)
    expect(a.box).toBeDefined()
    expect(a.box!.x).toBeLessThan(big.x) // room for the axis labels
    expect(a.box!.x + a.box!.width).toBeCloseTo(big.x + big.width, 5)
    expect(a.box!.height).toBe(CAP_BULLET_PAD + 14 + CAP_BULLET_BAR_H * 2 + CAP_BULLET_BAR_GAP + CAP_BULLET_PAD)
    expect(a.height).toBe(CAP_BULLET_BAR_H * 2 + CAP_BULLET_BAR_GAP)
    // Clicking zooms to focusW. The full card is mostly empty and would zoom out.
    expect(a.focusW).toBeDefined()
    expect(a.focusW!).toBeGreaterThanOrEqual(a.width)
    expect(a.focusW!).toBeLessThan(a.box!.width)
  })

  it('every pod card in a node shares one full width aligned with the node box', () => {
    const l = layoutGraphByCapacity(capNodes, usage, 'cpu', '', new Set(['host:big']))
    const big = l.rows.find((r) => r.host === 'big')!
    const widths = new Set(big.bullets.map((b) => b.box!.width))
    expect(widths.size).toBe(1)
    for (const b of big.bullets) {
      expect(b.box!.x + b.box!.width).toBeLessThanOrEqual(big.x + big.width + 0.01)
      expect(b.box!.y + b.box!.height).toBeLessThanOrEqual(big.y + big.height + 0.01)
    }
  })

  it('carries the node total usage as a backdrop value', () => {
    const l = layoutGraphByCapacity(capNodes, usage, 'cpu', '')
    expect(l.rows.find((r) => r.host === 'big')!.nodeUse).toBe(1200)
  })

  it('buckets host-less pods into an Unscheduled row', () => {
    const l = layoutGraphByCapacity([{ id: 'p', kind: 'Pod', name: 'p', health: 'Healthy' }], {}, 'cpu', '')
    expect(l.rows.map((r) => r.label)).toContain('Unscheduled')
  })

  it('returns empty geometry for no nodes', () => {
    const l = layoutGraphByCapacity([], {}, 'cpu', '')
    expect(l.rows).toEqual([])
    expect(l.nodes).toEqual([])
  })

  it('falls back to requests for the Use bar when metrics are absent', () => {
    const l = layoutGraphByCapacity(capNodes, {}, 'cpu', '')
    expect(l.hasUsage).toBe(false)
    const big = l.rows.find((r) => r.host === 'big')!
    const useSeg = big.useSegs.find((s) => s.node.id === 'pa')! // requests 500m, no usage
    const reqSeg = big.reqSegs.find((s) => s.node.id === 'pa')!
    expect(useSeg.width).toBeCloseTo(reqSeg.width, 5)
  })
})

describe('formatQuantity', () => {
  it('renders CPU millicores as cores or milli', () => {
    expect(formatQuantity(500, 'cpu')).toBe('500m')
    expect(formatQuantity(2000, 'cpu')).toBe('2')
    expect(formatQuantity(1500, 'cpu')).toBe('1.5')
  })
  it('renders memory bytes in binary units', () => {
    expect(formatQuantity(8 * 1024 ** 3, 'memory')).toBe('8Gi')
    expect(formatQuantity(512 * 1024 ** 2, 'memory')).toBe('512Mi')
  })
  it('renders undefined as an em dash', () => {
    expect(formatQuantity(undefined, 'cpu')).toBe('—')
  })
  it('renders an exact zero as a bare "0" (no unit), for both resources', () => {
    expect(formatQuantity(0, 'cpu')).toBe('0')
    expect(formatQuantity(0, 'memory')).toBe('0')
  })
  it('rounds sub-core CPU to whole millicores', () => {
    // Usage can have fractional millicores.
    expect(formatQuantity(99.6, 'cpu')).toBe('100m')
    expect(formatQuantity(999, 'cpu')).toBe('999m')
  })
  it('keeps up to two decimals of cores, dropping trailing zeros', () => {
    expect(formatQuantity(1250, 'cpu')).toBe('1.25')
    expect(formatQuantity(1200, 'cpu')).toBe('1.2')
  })
  it('uses the B unit for sub-1Ki memory and keeps one decimal for non-round larger units', () => {
    expect(formatQuantity(512, 'memory')).toBe('512B')
    expect(formatQuantity(8.5 * 1024 ** 3, 'memory')).toBe('8.5Gi')
    expect(formatQuantity(1024 ** 4, 'memory')).toBe('1Ti')
  })
  it('renders multi-core nodes with two significant decimals (live cluster shapes)', () => {
    // 4 or 2 would overstate what the node can schedule.
    expect(formatQuantity(3920, 'cpu')).toBe('3.92')
    expect(formatQuantity(1930, 'cpu')).toBe('1.93')
    expect(formatQuantity(1010, 'cpu')).toBe('1.01')
  })
  it('rounds a near-whole-core value to that whole core (the label cannot show it is slightly off)', () => {
    // Two decimals cannot show a difference of a few millicores.
    expect(formatQuantity(1995, 'cpu')).toBe('2')
    expect(formatQuantity(1996, 'cpu')).toBe('2')
    expect(formatQuantity(2005, 'cpu')).toBe('2')
  })
  it('caps memory at the largest known binary unit (Pi), never overflowing to exbi', () => {
    expect(formatQuantity(1024 ** 6, 'memory')).toBe('1024Pi')
  })
})

describe('layoutGraphWithOrphans', () => {
  const connected: KNode[] = [
    { id: 'dep', kind: 'Deployment', name: 'web', health: 'Healthy' },
    { id: 'pod', kind: 'Pod', name: 'web-x', health: 'Healthy' },
  ]
  const connEdges: KEdge[] = [{ from: 'dep', to: 'pod', type: 'ownerReference' }]
  const orphans: KNode[] = [
    ...Array.from({ length: 6 }, (_, i) => ({ id: `cm${i}`, kind: 'ConfigMap', name: `cm-${i}`, health: 'Healthy' as const })),
    { id: 'sec', kind: 'Secret', name: 'tls', health: 'Healthy' },
  ]

  it('lays the kind-grouped orphan section strictly BELOW the relationship trees', () => {
    const l = layoutGraphWithOrphans(connected, orphans, connEdges)
    const treeBottom = Math.max(...l.nodes.filter((n) => n.id === 'dep' || n.id === 'pod').map((n) => n.y + n.height / 2))
    const orphanTop = Math.min(...l.nodes.filter((n) => n.kind === 'ConfigMap' || n.kind === 'Secret').map((n) => n.y - n.height / 2))
    expect(orphanTop).toBeGreaterThan(treeBottom)
  })

  it('exposes per-kind orphan bands whose count folds the hidden cards back', () => {
    const l = layoutGraphWithOrphans(connected, orphans, connEdges)
    const byKind = Object.fromEntries(l.orphanGroups.map((g) => [g.kind, g.count]))
    expect(Object.keys(byKind).sort()).toEqual(['ConfigMap', 'Secret'])
    expect(byKind.ConfigMap).toBe(6)
    expect(byKind.Secret).toBe(1)
  })

  it('returns the bare relationship layout when there are no orphans', () => {
    const l = layoutGraphWithOrphans(connected, [], connEdges)
    expect(l.orphanGroups).toEqual([])
    expect(l.nodes).toHaveLength(2)
  })

  it('opens the orphan section flush at the top when there is no connected tree', () => {
    const l = layoutGraphWithOrphans([], orphans, [])
    const top = Math.min(...l.nodes.map((n) => n.y - n.height / 2))
    expect(top).toBeLessThan(NODE_HEIGHT * 2)
    expect(l.orphanGroups.length).toBe(2)
  })
})
