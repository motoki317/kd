import { describe, expect, it } from 'vitest'
import { nodeMatches } from './search'
import type { KNode } from './types'

const node: KNode = {
  id: '1',
  kind: 'Deployment',
  name: 'shop-web',
  health: 'Healthy',
  labels: { app: 'shop', tier: 'frontend' },
  images: ['registry.example.com/web:v2.1'],
}

describe('nodeMatches', () => {
  it('matches by name substring', () => {
    expect(nodeMatches(node, 'shop-w')).toBe(true)
  })

  it('matches by kind, case-insensitively', () => {
    expect(nodeMatches(node, 'deployment')).toBe(true)
  })

  it('matches by label key or value', () => {
    expect(nodeMatches(node, 'tier')).toBe(true)
    expect(nodeMatches(node, 'frontend')).toBe(true)
  })

  it('matches by container image', () => {
    expect(nodeMatches(node, 'web:v2')).toBe(true)
    expect(nodeMatches(node, 'registry.example.com')).toBe(true)
  })

  it('does not match unrelated text', () => {
    expect(nodeMatches(node, 'postgres')).toBe(false)
  })

  it('never matches an empty query', () => {
    expect(nodeMatches(node, '')).toBe(false)
  })

  it('tolerates a node without labels or images', () => {
    const bare: KNode = { id: '2', kind: 'ConfigMap', name: 'settings', health: 'Healthy' }
    expect(nodeMatches(bare, 'settings')).toBe(true)
    expect(nodeMatches(bare, 'nginx')).toBe(false)
  })

  it('matches by status — finding "CrashLoopBackOff" reveals every troubled pod at once', () => {
    const crashing: KNode = { id: '3', kind: 'Pod', name: 'p', health: 'Degraded', status: 'CrashLoopBackOff' }
    expect(nodeMatches(crashing, 'crashloop')).toBe(true)
  })

  it('matches by host so "node-1" finds every pod scheduled on it', () => {
    const onNode: KNode = { id: '4', kind: 'Pod', name: 'p', health: 'Healthy', host: 'worker-3' }
    expect(nodeMatches(onNode, 'worker-3')).toBe(true)
  })

  it('matches by cluster IP and external IP so an address pastes in to find its service', () => {
    const svc: KNode = { id: '5', kind: 'Service', name: 's', health: 'Healthy', clusterIP: '10.96.0.7', externalIP: '203.0.113.7' }
    expect(nodeMatches(svc, '10.96.0.7')).toBe(true)
    expect(nodeMatches(svc, '203.0.113.7')).toBe(true)
  })

  it('matches the "pvc" short-name alias so searching "PVC" finds a PersistentVolumeClaim', () => {
    const pvc: KNode = { id: '6', kind: 'PersistentVolumeClaim', name: 'data', health: 'Healthy' }
    expect(nodeMatches(pvc, 'pvc')).toBe(true)
  })

  it('matches kubectl short names that are not substrings of the full kind', () => {
    const svc: KNode = { id: '7', kind: 'Service', name: 's', health: 'Healthy' }
    const sts: KNode = { id: '8', kind: 'StatefulSet', name: 'db', health: 'Healthy' }
    expect(nodeMatches(svc, 'svc')).toBe(true)
    expect(nodeMatches(sts, 'sts')).toBe(true)
  })

  describe('Kind/name predicate', () => {
    const pod: KNode = { id: 'p1', kind: 'Pod', name: 'web-abc', health: 'Healthy' }
    const dep: KNode = { id: 'd1', kind: 'Deployment', name: 'web', health: 'Healthy' }
    const cm: KNode = { id: 'cm1', kind: 'ConfigMap', name: 'web-config', health: 'Healthy' }

    it('"Pod/web" matches a Pod whose name contains "web" but not a Deployment "web"', () => {
      expect(nodeMatches(pod, 'Pod/web')).toBe(true)
      expect(nodeMatches(dep, 'Pod/web')).toBe(false)
      expect(nodeMatches(cm, 'Pod/web')).toBe(false)
    })

    it('kubectl short names work on the kind side too: "po/web" → Pod', () => {
      expect(nodeMatches(pod, 'po/web')).toBe(true)
      expect(nodeMatches(dep, 'deploy/web')).toBe(true)
    })

    it('"po/" matches Pods by prefix, NOT kinds that merely contain "po" mid-word', () => {
      // Regression: "po" also occurs in Endpoints and NetworkPolicy.
      const ep: KNode = { id: 'e1', kind: 'Endpoints', name: 'ui', health: 'Healthy' }
      const np: KNode = { id: 'n1', kind: 'NetworkPolicy', name: 'ui', health: 'Healthy' }
      const uiPod: KNode = { id: 'up1', kind: 'Pod', name: 'ui-x', health: 'Healthy' }
      expect(nodeMatches(uiPod, 'po/ui')).toBe(true)
      expect(nodeMatches(ep, 'po/ui')).toBe(false)
      expect(nodeMatches(np, 'po/ui')).toBe(false)
      // Known limit: a kind that starts with "Po" still matches.
      const pep: KNode = { id: 'pe1', kind: 'PolicyEndpoint', name: 'ui', health: 'Healthy' }
      expect(nodeMatches(pep, 'po/ui')).toBe(true)
    })

    it('"Pod/" with empty name half lights up every Pod (mid-edit case)', () => {
      // The user is still typing the name.
      expect(nodeMatches(pod, 'Pod/')).toBe(true)
      expect(nodeMatches(dep, 'Pod/')).toBe(false)
    })

    it('"/web" with empty kind half is name-only — matches the Deployment too', () => {
      expect(nodeMatches(dep, '/web')).toBe(true)
      expect(nodeMatches(pod, '/web')).toBe(true)
      expect(nodeMatches(cm, '/web')).toBe(true)
    })

    it('more than one slash is treated as plain substring (paths in labels etc.)', () => {
      const labeled: KNode = { id: 'l1', kind: 'Pod', name: 'x', health: 'Healthy', labels: { path: 'a/b/c' } }
      expect(nodeMatches(labeled, 'a/b/c')).toBe(true)
    })

    it('a single-slash query that is not a kind still matches label keys and images', () => {
      // Regression: one slash made this a Kind/name query, and the label key was not found.
      const labeled: KNode = {
        id: 'l2', kind: 'Pod', name: 'x', health: 'Healthy',
        labels: { 'app.kubernetes.io/managed-by': 'Helm' },
      }
      expect(nodeMatches(labeled, 'app.kubernetes.io/managed-by')).toBe(true)
      const imaged: KNode = {
        id: 'i1', kind: 'Pod', name: 'y', health: 'Healthy',
        images: ['registry.example.com/team-a/api:v2'],
      }
      expect(nodeMatches(imaged, 'team-a/api')).toBe(true)
      expect(nodeMatches(imaged, 'Pod/zzz')).toBe(false)
    })
  })
})
