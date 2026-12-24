package graph

import (
	"reflect"
	"slices"
)

// Patch lets the graph stream change the client's store without replacing it. See
// docs/ADR/20261224-event-streams-over-websocket.md.
type Patch struct {
	UpsertNodes   []Node   `json:"upsertNodes,omitempty"`
	RemoveNodeIDs []string `json:"removeNodeIds,omitempty"`
	UpsertEdges   []Edge   `json:"upsertEdges,omitempty"`
	RemoveEdges   []Edge   `json:"removeEdges,omitempty"`
}

func (p Patch) Empty() bool {
	return len(p.UpsertNodes) == 0 && len(p.RemoveNodeIDs) == 0 &&
		len(p.UpsertEdges) == 0 && len(p.RemoveEdges) == 0
}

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
