package graph

import (
	"reflect"
	"slices"
)

// Patch is the incremental change between two graphs, sent over the SSE watch feed so the
// client mutates its store instead of replacing it. See docs/ADR/20260527-realtime-transport-sse.md.
type Patch struct {
	UpsertNodes   []Node   `json:"upsertNodes,omitempty"`
	RemoveNodeIDs []string `json:"removeNodeIds,omitempty"`
	UpsertEdges   []Edge   `json:"upsertEdges,omitempty"`
	RemoveEdges   []Edge   `json:"removeEdges,omitempty"`
}

// Empty reports whether the patch carries no changes.
func (p Patch) Empty() bool {
	return len(p.UpsertNodes) == 0 && len(p.RemoveNodeIDs) == 0 &&
		len(p.UpsertEdges) == 0 && len(p.RemoveEdges) == 0
}

// Diff computes the changes needed to turn prev into next: nodes added or changed are upserts,
// nodes gone are removals, and edges (whose identity is from/to/type) are added or removed.
// Output is deterministic (sorted), matching the builder's ordering.
func Diff(prev, next *Graph) Patch {
	var p Patch

	prevNodes := make(map[string]*Node, len(prev.Nodes))
	for i := range prev.Nodes {
		prevNodes[prev.Nodes[i].ID] = &prev.Nodes[i]
	}
	nextIDs := make(map[string]bool, len(next.Nodes))
	for i := range next.Nodes {
		n := &next.Nodes[i]
		nextIDs[n.ID] = true
		if !reflect.DeepEqual(prevNodes[n.ID], n) {
			p.UpsertNodes = append(p.UpsertNodes, *n)
		}
	}
	for _, n := range prev.Nodes {
		if !nextIDs[n.ID] {
			p.RemoveNodeIDs = append(p.RemoveNodeIDs, n.ID)
		}
	}

	prevEdges := make(map[Edge]bool, len(prev.Edges))
	for _, e := range prev.Edges {
		prevEdges[e] = true
	}
	nextEdges := make(map[Edge]bool, len(next.Edges))
	for _, e := range next.Edges {
		nextEdges[e] = true
		if !prevEdges[e] {
			p.UpsertEdges = append(p.UpsertEdges, e)
		}
	}
	for _, e := range prev.Edges {
		if !nextEdges[e] {
			p.RemoveEdges = append(p.RemoveEdges, e)
		}
	}

	slices.Sort(p.RemoveNodeIDs)
	return p
}
