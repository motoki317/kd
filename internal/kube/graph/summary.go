package graph

import "k8s.io/apimachinery/pkg/runtime"

var severity = map[Health]int{
	HealthDegraded:    4,
	HealthProgressing: 3,
	HealthUnknown:     2,
	HealthSuspended:   1,
	HealthHealthy:     0,
}

// Summary is the wire format of both /namespaces and the `summary` stream event.
type Summary struct {
	Health   Health `json:"health"`
	NonReady int    `json:"nonReady,omitempty"` // excludes Unknown
}

// Summarize reads the health in the graph, not of the raw objects, so that the sidebar agrees with the
// topology.
func Summarize(objs []runtime.Object) Summary {
	return summarize(objs, false)
}

// SummarizeCluster counts only cluster-scoped resources.
func SummarizeCluster(objs []runtime.Object) Summary {
	return summarize(objs, true)
}

func summarize(objs []runtime.Object, clusterScope bool) Summary {
	return SummarizeBuilt(Build(objs), clusterScope)
}

// SummarizeBuilt lets the stream summarize the graph that it sends, without a second build.
func SummarizeBuilt(g *Graph, clusterScope bool) Summary {
	s := Summary{Health: HealthHealthy}
	for _, n := range g.Nodes {
		// A namespace snapshot also carries the cluster-scoped ends of its edges, such as PVs. Their
		// health belongs to the cluster.
		if clusterScope != (n.Namespace == "") {
			continue
		}
		// Nobody can act on Unknown, and counting it would turn healthy namespaces gray.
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
