// Mirrors the Go API JSON (internal/kube/graph). Update both by hand.

export type Health = 'Healthy' | 'Progressing' | 'Degraded' | 'Suspended' | 'Unknown'

export type EdgeType =
  | 'ownerReference'
  | 'scheduledOn'
  | 'selects'
  | 'routes'
  | 'mounts'
  | 'usesServiceAccount'
  | 'binds'
  // From fields of a custom resource, such as Workflow → WorkflowTemplate.
  | 'refers'
  // PodDisruptionBudget → Pod
  | 'guards'
  // NetworkPolicy → Pod
  | 'governs'
  // ServiceMonitor or VMServiceScrape → Service
  | 'scrapes'

export type GroupBy = 'relationship' | 'nodes' | 'kind'

export type RelCategory = 'ownership' | 'network' | 'volumes' | 'rbac' | 'scheduling' | 'monitoring'

// CPU in millicores, memory in bytes. A missing field means "not set", which differs from 0: the
// views mark an unconstrained Pod.
export interface Resources {
  cpuMilli?: number
  memBytes?: number
  pods?: number
}

// Live values from metrics-server, sent in the `capacity` event.
export interface ResourceUsage {
  cpuMilli?: number
  memBytes?: number
  // Only for Pods with several containers.
  containers?: ContainerUsage[]
}

// A missing number means zero.
export interface ContainerUsage {
  name: string
  cpuMilli?: number
  memBytes?: number
}

// By UID of Nodes and Pods. Not part of KNode, so that the refresh every 15 s does not touch the
// graph store.
interface Usage {
  items: Record<string, ResourceUsage>
}

// Always the whole cluster, because a node also runs Pods of other namespaces. `usage` is absent
// without metrics-server.
export interface Capacity {
  nodes: KNode[]
  usage?: Usage
}

export interface KNode {
  id: string
  kind: string
  apiVersion?: string
  namespace?: string
  name: string
  health: Health
  loggable?: boolean
  status?: string
  message?: string // why it is unhealthy
  createdAt?: string
  restarts?: number
  containers?: string[]
  initContainers?: string[]
  ephemeralContainers?: string[]
  images?: string[]
  host?: string
  capacity?: string
  taints?: string // "key[=value]:Effect, …"
  netpol?: string[] // target and rules per direction
  scrapes?: string[] // target selector and endpoints
  // `allocatable` is a Node's schedulable part, and `capacityRes` its physical total. Usage can
  // exceed `allocatable`, because kubelet and the runtime use the reserved part. `requests` and
  // `limits` are a Pod's totals, absent when neither the Pod nor a container sets them.
  allocatable?: Resources
  capacityRes?: Resources
  requests?: Resources
  limits?: Resources
  clusterIP?: string
  externalIP?: string
  ports?: string[]
  selector?: string // a Service's, "k=v, k=v"
  nodeSelector?: string // a DaemonSet's; if it matches no node, "0/0" is healthy
  routes?: string[]
  rules?: string[]
  roleRef?: string
  subjects?: string[]
  dataKeys?: string[] // "key · size", never values
  quotaUsage?: string[] // "resource · used / hard"
  secretType?: string
  accessModes?: string // "RWO/RWX"
  storageClass?: string
  lastRun?: string // RFC3339
  active?: number // running Pods of a Job, or Jobs of a CronJob
  failed?: number // failed Pods of a Job
  scaleReplicas?: string // "current[ → desired]"
  scaleRange?: string // "2–10"
  scaleMetrics?: string // "cpu 72% / 80%" (current / target)
  appDest?: string // "[cluster/]namespace"
  appRevision?: string // short SHA or tag
  pdbPolicy?: string // "min 2" / "max 1"
  disruptions?: string // evictions allowed now; "0" blocks a node drain
  provisioner?: string
  reclaimPolicy?: string
  volumeBinding?: string
  expandable?: boolean
  certNames?: string // commonName and dnsNames, joined
  certIssuer?: string
  certExpiry?: string // RFC3339, absent until the first issuance
  issuerConfig?: string // "ACME · Let's Encrypt", "CA", …
  endpoints?: { ready: number; total: number }
  containerStatuses?: ContainerStatus[]
  labels?: Record<string, string>
  ownerUIDs?: string[]
}

export interface ContainerStatus {
  name: string
  ready: boolean
  restarts?: number
  state: string // "Running", "Waiting: CrashLoopBackOff", "Terminated: Completed"
  init?: boolean
  sidecar?: boolean
  ephemeral?: boolean
  image?: string // the image that runs now
  lastTerminated?: string // the previous exit, "OOMKilled (exit 137)"
  // The container's own values, absent when not set. A container near its memory limit is not
  // visible in the Pod's total.
  cpuLimitMilli?: number
  memLimitBytes?: number
  cpuRequestMilli?: number
  memRequestBytes?: number
  // RFC3339
  lastRestartAt?: string
}

export interface KEdge {
  from: string
  to: string
  type: EdgeType
}

export interface KGraph {
  nodes: KNode[]
  edges: KEdge[]
}

export interface Patch {
  upsertNodes?: KNode[]
  removeNodeIds?: string[]
  upsertEdges?: KEdge[]
  removeEdges?: KEdge[]
}
