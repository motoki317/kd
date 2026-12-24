package graph

import (
	"k8s.io/apimachinery/pkg/apis/meta/v1/unstructured"
)

// Gateway API kinds have Accepted, Programmed, and ResolvedRefs conditions, never Ready or Available.
func gatewayAPIHealth(u *unstructured.Unstructured, kind string) Health {
	switch kind {
	case "Gateway":
		if crConditionStatus(u, "Accepted") == "False" || crConditionStatus(u, "Programmed") == "False" {
			return HealthDegraded
		}
		if crConditionStatus(u, "Programmed") == "True" {
			return HealthHealthy
		}
		return HealthProgressing
	case "GatewayClass":
		switch crConditionStatus(u, "Accepted") {
		case "True":
			return HealthHealthy
		case "False":
			return HealthDegraded
		default:
			return HealthUnknown
		}
	case "HTTPRoute", "GRPCRoute", "TCPRoute", "TLSRoute", "UDPRoute":
		return gatewayRouteHealth(u)
	default:
		return crHealthFromConditions(u)
	}
}

// PartiallyInvalid means that the controller dropped some rules. A route without parents is still
// attaching.
func gatewayRouteHealth(u *unstructured.Unstructured) Health {
	parents, found, _ := unstructured.NestedSlice(u.Object, "status", "parents")
	if !found || len(parents) == 0 {
		return HealthProgressing
	}
	for _, p := range parents {
		m, ok := p.(map[string]any)
		if !ok {
			continue
		}
		conds, _, _ := unstructured.NestedSlice(m, "conditions")
		for _, c := range conds {
			cm, ok := c.(map[string]any)
			if !ok {
				continue
			}
			typ, _ := cm["type"].(string)
			status, _ := cm["status"].(string)
			switch typ {
			case "Accepted", "ResolvedRefs":
				if status == "False" {
					return HealthDegraded
				}
			case "PartiallyInvalid":
				if status == "True" {
					return HealthDegraded
				}
			}
		}
	}
	return HealthHealthy
}

func gatewayStatusSummary(u *unstructured.Unstructured, kind string) string {
	switch kind {
	case "Gateway":
		switch {
		case crConditionStatus(u, "Programmed") == "True":
			return "Programmed"
		case crConditionStatus(u, "Accepted") == "False":
			return "Rejected"
		case crConditionStatus(u, "Programmed") == "False":
			return "Not Programmed"
		}
	case "GatewayClass":
		switch crConditionStatus(u, "Accepted") {
		case "True":
			return "Accepted"
		case "False":
			return "Rejected"
		}
	case "HTTPRoute", "GRPCRoute", "TCPRoute", "TLSRoute", "UDPRoute":
		switch gatewayRouteHealth(u) {
		case HealthHealthy:
			return "Accepted"
		case HealthDegraded:
			return "Ref error"
		case HealthProgressing:
			return "Attaching"
		}
	}
	return ""
}
