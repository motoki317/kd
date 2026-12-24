package graph

import (
	"cmp"
	"slices"

	"k8s.io/apimachinery/pkg/runtime/schema"
)

type PodIdentity struct {
	Namespace string
	Name      string
}

// DescendantPods returns the Pods that id owns at any depth, or id itself when it is a Pod.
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

func (g *Graph) NodeID(namespace, kind, name string) string {
	for _, n := range g.Nodes {
		if n.Namespace == namespace && QualifiedKind(n.APIVersion, n.Kind) == kind && n.Name == name {
			return n.ID
		}
	}
	return ""
}

// DescendantIDs returns id and everything that it owns at any depth, sorted.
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
