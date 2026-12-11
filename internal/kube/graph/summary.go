package graph

import "k8s.io/apimachinery/pkg/runtime"

// severity orders health from most to least attention-worthy, for rolling many resources up into
// a single namespace indicator.
var severity = map[Health]int{
	HealthDegraded:    4,
	HealthProgressing: 3,
	HealthUnknown:     2,
	HealthSuspended:   1,
	HealthHealthy:     0,
}

// Summary rolls a namespace up to its worst resource health plus how many resources are not Healthy,
// so the sidebar can both flag trouble (the dot color) and convey its scale (the count). JSON tags
// match the /namespaces and SSE `summary` event wire format, so the client uses one shape for both.
type Summary struct {
	Health   Health `json:"health"`
	NonReady int    `json:"nonReady,omitempty"` // actionable not-Healthy resources (Unknown ignored entirely) — the count behind the dot
}

// Summarize rolls a namespace snapshot up to its worst resource health and non-ready count, so the
// UI can show cluster state at a glance without opening each namespace. It rolls up the built graph's
// node health (not raw per-object health) so the sidebar agrees with the topology — including
// graph-derived signals like a Service with no ready endpoints. Build already drops historical noise,
// so an empty namespace reports Healthy with a zero count.
func Summarize(objs []runtime.Object) Summary {
	return summarize(objs, false)
}

// SummarizeCluster is the cluster pseudo-namespace counterpart of Summarize: rolls up only the
// cluster-scoped resources in the snapshot, so the sidebar's [cluster] entry can flag Node /
// PV / cluster-CR trouble at a glance. Namespaced ride-along objects are ignored — they
// belong to a namespace's health, not the cluster's.
func SummarizeCluster(objs []runtime.Object) Summary {
	return summarize(objs, true)
}

func summarize(objs []runtime.Object, clusterScope bool) Summary {
	return SummarizeBuilt(Build(objs), clusterScope)
}

// SummarizeBuilt lets the stream summarize the same graph it sends, without rebuilding it.
// clusterScope selects cluster-scoped nodes instead of namespaced nodes.
func SummarizeBuilt(g *Graph, clusterScope bool) Summary {
	s := Summary{Health: HealthHealthy}
	for _, n := range g.Nodes {
		// Per-namespace rollup skips cluster-scoped ride-along (a cordoned Node would otherwise
		// flag every namespace that's scheduled on it). The cluster rollup is the inverse — only
		// cluster-scoped objects.
		if clusterScope != (n.Namespace == "") {
			continue
		}
		// Unknown is ignored entirely — both the count AND the dot color. kd can't classify these
		// (often custom resources), so they're noise an operator can't act on: counting them
		// inflated the badge, and letting them set the color painted otherwise-healthy namespaces
		// a misleading gray. Skipping them means a namespace reads by its actionable resources
		// alone (Healthy/Progressing/Degraded/Suspended).
		if n.Health == HealthUnknown {
			continue
		}
		if n.Health != HealthHealthy {
			s.NonReady++
		}
		if severity[n.Health] > severity[s.Health] {
			s.Health = n.Health
		}
	}
	return s
}
