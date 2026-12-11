package graph

import (
	"cmp"
	"slices"

	"k8s.io/apimachinery/pkg/runtime/schema"
)

// PodIdentity identifies a pod across a multi-namespace snapshot.
type PodIdentity struct {
	Namespace string
	Name      string
}

// DescendantPods returns every Pod reachable from the given node by following ownerReference edges
// downward, qualified by namespace for multi-namespace snapshots. BuildForLogs keeps completed pods
// reachable here even though the displayed graph drops them.
func (g *Graph) DescendantPods(id string) []PodIdentity {
	byID := make(map[string]Node, len(g.Nodes))
	for _, n := range g.Nodes {
		byID[n.ID] = n
	}
	var pods []PodIdentity
	for _, descendantID := range g.DescendantIDs(id) {
		if n := byID[descendantID]; QualifiedKind(n.APIVersion, n.Kind) == "Pod" {
			pods = append(pods, PodIdentity{Namespace: n.Namespace, Name: n.Name})
		}
	}
	slices.SortFunc(pods, func(a, b PodIdentity) int {
		return cmp.Or(cmp.Compare(a.Namespace, b.Namespace), cmp.Compare(a.Name, b.Name))
	})
	return pods
}

func QualifiedKind(apiVersion, kind string) string {
	return schema.FromAPIVersionAndKind(apiVersion, kind).GroupKind().String()
}

// NodeID returns the id of the node with the given kind and name, or "" if none — a small helper for
// API handlers resolving a {kind}/{name} request path to a graph node.
func (g *Graph) NodeID(namespace, kind, name string) string {
	for _, n := range g.Nodes {
		if n.Namespace == namespace && QualifiedKind(n.APIVersion, n.Kind) == kind && n.Name == name {
			return n.ID
		}
	}
	return ""
}

// DescendantIDs returns the given node's id plus every node reachable from it through
// ownerReference edges (the whole subtree). Used to aggregate a controller's events across its
// ReplicaSets and Pods, where the actionable events (scheduling, image pull) actually land.
func (g *Graph) DescendantIDs(id string) []string {
	children := map[string][]string{}
	for _, e := range g.Edges {
		if e.Type == EdgeOwner {
			children[e.From] = append(children[e.From], e.To)
		}
	}
	var out []string
	seen := map[string]bool{}
	var walk func(string)
	walk = func(cur string) {
		if seen[cur] {
			return
		}
		seen[cur] = true
		out = append(out, cur)
		for _, c := range children[cur] {
			walk(c)
		}
	}
	walk(id)
	slices.Sort(out)
	return out
}
