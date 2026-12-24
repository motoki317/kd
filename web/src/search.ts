import { kindAliases } from './names'
import type { KNode } from './types'

// Case-insensitive substring match on what a user may know about a resource. Exactly one "/" makes
// the query "Kind/name", the form that kd copies. An empty half matches everything, so that "Pod/"
// already lights up Pods.
export function nodeMatches(n: KNode, query: string): boolean {
  const q = query.toLowerCase()
  if (!q) return false
  const slash = q.indexOf('/')
  if (slash >= 0 && q.indexOf('/', slash + 1) === -1) {
    const kindQ = q.slice(0, slash)
    const nameQ = q.slice(slash + 1)
    if (!kindQ && !nameQ) return false
    // The kind matches by prefix. As a substring, "po/" would match Endpoints and NetworkPolicy.
    const kindOk =
      !kindQ ||
      n.kind.toLowerCase().startsWith(kindQ) ||
      kindAliases(n.kind).some((a) => a.startsWith(kindQ))
    const nameOk = !nameQ || n.name.toLowerCase().includes(nameQ)
    if (kindOk && nameOk) return true
    // Do not return false here: "app.kubernetes.io/managed-by" and "team/app" also contain one "/".
  }
  if (n.name.toLowerCase().includes(q)) return true
  if (n.kind.toLowerCase().includes(q)) return true
  if (kindAliases(n.kind).some((a) => a.includes(q))) return true
  if (n.status?.toLowerCase().includes(q)) return true
  if (n.host?.toLowerCase().includes(q)) return true
  if (n.clusterIP?.toLowerCase().includes(q)) return true
  if (n.externalIP?.toLowerCase().includes(q)) return true
  if (n.images?.some((img) => img.toLowerCase().includes(q))) return true
  if (n.labels) {
    for (const [k, v] of Object.entries(n.labels)) {
      if (k.toLowerCase().includes(q) || v.toLowerCase().includes(q)) return true
    }
  }
  return false
}
