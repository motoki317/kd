package graph

import (
	"fmt"
	"strings"
)

// A Service has no health of its own, so without this check one with no Ready backend looks Healthy.
// One Ready backend still serves traffic, so a partial ratio is not a fault.
func annotateServiceEndpoints(nodes []Node, endpoints map[string]*Endpoints) {
	for i := range nodes {
		ep, ok := endpoints[nodes[i].ID]
		if !ok {
			continue
		}
		nodes[i].Endpoints = ep
		if ep.Ready > 0 {
			continue
		}
		nodes[i].Health = HealthDegraded
		if ep.Total == 0 {
			nodes[i].Status = "no endpoints"
		} else {
			nodes[i].Status = fmt.Sprintf("0/%d ready", ep.Total)
			// The pods can all be Ready here, so the reason must be on the Service.
			if len(ep.UnresolvedPorts) > 0 {
				nodes[i].Message = fmt.Sprintf(
					"targetPort %q matches no container port name on the selected pods — traffic has nowhere to go",
					strings.Join(ep.UnresolvedPorts, `", "`))
			}
		}
	}
}
