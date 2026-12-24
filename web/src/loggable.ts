import type { KNode } from './types'

function childrenByOwner(nodes: KNode[]): Map<string, KNode[]> {
  const childrenOf = new Map<string, KNode[]>()
  for (const n of nodes) {
    for (const owner of n.ownerUIDs ?? []) {
      const arr = childrenOf.get(owner)
      if (arr) arr.push(n)
      else childrenOf.set(owner, [n])
    }
  }
  return childrenOf
}

// `seen` counts a Pod once even if two owners lead to it.
export function descendantPods(rootId: string, nodes: KNode[]): KNode[] {
  const childrenOf = childrenByOwner(nodes)
  const pods: KNode[] = []
  const seen = new Set<string>()
  const stack = [rootId]
  while (stack.length > 0) {
    const id = stack.pop()!
    for (const child of childrenOf.get(id) ?? []) {
      if (seen.has(child.id)) continue
      seen.add(child.id)
      if (child.kind === 'Pod') pods.push(child)
      else stack.push(child.id)
    }
  }
  return pods
}
