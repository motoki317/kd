// Package graph turns a snapshot of Kubernetes objects into typed nodes and edges with normalized
// health. See docs/ADR/20260527-resource-relationship-graph.md.
package graph

type EdgeType string

const (
	// Owner → dependent, from metadata.ownerReferences.
	EdgeOwner EdgeType = "ownerReference"
	// Pod → Node.
	EdgeScheduledOn EdgeType = "scheduledOn"
	// Service → Pod.
	EdgeSelects EdgeType = "selects"
	// Ingress, Gateway API route, or IngressRoute → Service.
	EdgeRoutes EdgeType = "routes"
	// Pod → ConfigMap, Secret, or PVC, and PVC → PV.
	EdgeMounts EdgeType = "mounts"
	// Pod → ServiceAccount.
	EdgeUsesServiceAccount EdgeType = "usesServiceAccount"
	// RoleBinding or ClusterRoleBinding → its role and ServiceAccount subjects.
	EdgeBinds EdgeType = "binds"
	// Custom resource, or a built-in kind without typed logic such as an HPA → an object that its spec names.
	EdgeRefers EdgeType = "refers"
	// PodDisruptionBudget → Pod.
	EdgeGuards EdgeType = "guards"
	// NetworkPolicy → Pod.
	EdgeGoverns EdgeType = "governs"
	// ServiceMonitor or VMServiceScrape → Service.
	EdgeScrapes EdgeType = "scrapes"
)

type Health string

const (
	HealthHealthy     Health = "Healthy"
	HealthProgressing Health = "Progressing"
	HealthDegraded    Health = "Degraded"
	HealthSuspended   Health = "Suspended"
	HealthUnknown     Health = "Unknown"
)

type Node struct {
	ID         string `json:"id"` // object UID, or "kind/namespace/name" without one
	Kind       string `json:"kind"`
	APIVersion string `json:"apiVersion,omitempty"`
	Namespace  string `json:"namespace,omitempty"`
	Name       string `json:"name"`
	Health     Health `json:"health"`
	// Loggable is computed server-side because the displayed graph can omit completed or cross-scope pods.
	Loggable            bool              `json:"loggable,omitempty"`
	Status              string            `json:"status,omitempty"`
	Message             string            `json:"message,omitempty"`    // empty when Healthy
	CreatedAt           string            `json:"createdAt,omitempty"`  // RFC3339
	Restarts            int32             `json:"restarts,omitempty"`   // init containers included
	Containers          []string          `json:"containers,omitempty"` // app containers only
	InitContainers      []string          `json:"initContainers,omitempty"`
	EphemeralContainers []string          `json:"ephemeralContainers,omitempty"`
	Images              []string          `json:"images,omitempty"`
	Host                string            `json:"host,omitempty"`         // spec.nodeName
	Capacity            string            `json:"capacity,omitempty"`     // a Node's allocatable CPU, memory, and pods
	Taints              string            `json:"taints,omitempty"`       // "key[=value]:Effect, …"
	NetPol              []string          `json:"netpol,omitempty"`       // the target pods, then one line per rule
	ClusterIP           string            `json:"clusterIP,omitempty"`    // or "headless", or the ExternalName target
	ExternalIP          string            `json:"externalIP,omitempty"`   // "pending" until a LoadBalancer gets an address
	Ports               []string          `json:"ports,omitempty"`        // "[name ]port[→target][:nodePort]/proto"
	Selector            string            `json:"selector,omitempty"`     // a Service's, "k=v, k=v"
	NodeSelector        string            `json:"nodeSelector,omitempty"` // a DaemonSet's, "k=v, k=v"
	Routes              []string          `json:"routes,omitempty"`       // "match → service:port"
	Scrapes             []string          `json:"scrapes,omitempty"`      // the target selector, then one line per endpoint
	Rules               []string          `json:"rules,omitempty"`        // "resources: verbs"
	RoleRef             string            `json:"roleRef,omitempty"`      // "Kind/name"
	Subjects            []string          `json:"subjects,omitempty"`     // "Kind: [namespace/]name"
	DataKeys            []string          `json:"dataKeys,omitempty"`     // "key · size"; never values, because Secrets have this too
	SecretType          string            `json:"secretType,omitempty"`
	AccessModes         string            `json:"accessModes,omitempty"` // "RWO/ROX"
	StorageClass        string            `json:"storageClass,omitempty"`
	LastRun             string            `json:"lastRun,omitempty"`       // a CronJob's last schedule time, RFC3339
	Active              int32             `json:"active,omitempty"`        // a Job's running pods, or a CronJob's running jobs
	Failed              int32             `json:"failed,omitempty"`        // a Job's failed pods
	ScaleReplicas       string            `json:"scaleReplicas,omitempty"` // "3", "3 → 5", or "5 · at max"
	ScaleRange          string            `json:"scaleRange,omitempty"`    // "2–10"
	ScaleMetrics        string            `json:"scaleMetrics,omitempty"`  // "cpu 72% / 80%" (current / target)
	AppDest             string            `json:"appDest,omitempty"`       // "[cluster/]namespace"
	AppRevision         string            `json:"appRevision,omitempty"`   // the revision that Argo CD compared with; not deployed yet while OutOfSync
	QuotaUsage          []string          `json:"quotaUsage,omitempty"`    // "resource · used / hard"
	PDBPolicy           string            `json:"pdbPolicy,omitempty"`     // "min 2" or "max 50%"
	Disruptions         string            `json:"disruptions,omitempty"`   // a string, so that "0" survives omitempty
	Provisioner         string            `json:"provisioner,omitempty"`
	ReclaimPolicy       string            `json:"reclaimPolicy,omitempty"`
	VolumeBinding       string            `json:"volumeBinding,omitempty"`
	Expandable          bool              `json:"expandable,omitempty"`
	CertNames           string            `json:"certNames,omitempty"`
	CertIssuer          string            `json:"certIssuer,omitempty"`
	CertExpiry          string            `json:"certExpiry,omitempty"`   // RFC3339; empty until the first issuance
	IssuerConfig        string            `json:"issuerConfig,omitempty"` // "ACME · Let's Encrypt", "CA", …
	Labels              map[string]string `json:"labels,omitempty"`
	OwnerUIDs           []string          `json:"ownerUIDs,omitempty"`
	// Init containers first, then app, then ephemeral.
	ContainerStatuses []ContainerStatus `json:"containerStatuses,omitempty"`
	// nil for a Service without a selector. A selector that matches no pod gives 0/0, so that the client
	// can tell the two apart.
	Endpoints *Endpoints `json:"endpoints,omitempty"`
	// Quantities for the capacity view. nil where a kind has none, so that the client draws no zero.
	Allocatable *Resources `json:"allocatable,omitempty"`
	CapacityRes *Resources `json:"capacityRes,omitempty"` // total, including the system-reserved share
	Requests    *Resources `json:"requests,omitempty"`
	Limits      *Resources `json:"limits,omitempty"`
}

// Resources holds quantities in canonical units. A nil field means that nothing sets it, which
// differs from 0.
type Resources struct {
	CPUMilli *int64 `json:"cpuMilli,omitempty"`
	MemBytes *int64 `json:"memBytes,omitempty"`
	Pods     *int64 `json:"pods,omitempty"`
}

// Endpoints counts only the selected pods that are not finished.
type Endpoints struct {
	Ready int `json:"ready"`
	Total int `json:"total"`
	// Named targetPorts that no selected pod's containers declare, so Kubernetes creates no endpoint
	// for them. Empty when a numeric targetPort routes anyway.
	UnresolvedPorts []string `json:"unresolvedPorts,omitempty"`
}

type ContainerStatus struct {
	Name      string `json:"name"`
	Ready     bool   `json:"ready"`
	Restarts  int32  `json:"restarts,omitempty"`
	State     string `json:"state"`               // "Running", "Waiting: CrashLoopBackOff", "Terminated: Completed"
	Init      bool   `json:"init,omitempty"`      // native sidecars included
	Sidecar   bool   `json:"sidecar,omitempty"`   // an init container with restartPolicy: Always, so its bounds count in the pod total
	Ephemeral bool   `json:"ephemeral,omitempty"` // a debug container, which has no probes or resources
	Image     string `json:"image,omitempty"`     // the spec image; see containerStat
	// Why the previous run exited, such as "OOMKilled (exit 137)". Empty while State is Terminated.
	LastTerminated string `json:"lastTerminated,omitempty"`
	// For limits and requests, zero means that none is declared.
	CPULimitMilli   int64 `json:"cpuLimitMilli,omitempty"`
	MemLimitBytes   int64 `json:"memLimitBytes,omitempty"`
	CPURequestMilli int64 `json:"cpuRequestMilli,omitempty"`
	MemRequestBytes int64 `json:"memRequestBytes,omitempty"`
	// When the previous run exited, RFC3339.
	LastRestartAt string `json:"lastRestartAt,omitempty"`
}

type Edge struct {
	From string   `json:"from"`
	To   string   `json:"to"`
	Type EdgeType `json:"type"`
}

type Graph struct {
	Nodes []Node `json:"nodes"`
	Edges []Edge `json:"edges"`
}
