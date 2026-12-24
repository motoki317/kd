package graph

import (
	"k8s.io/apimachinery/pkg/apis/meta/v1/unstructured"
)

// A CRD has the conditions Established and NamesAccepted, never Ready or Available.
func crdHealth(u *unstructured.Unstructured) Health {
	conds := conditionStatuses(u)
	if conds["NamesAccepted"] == "False" {
		return HealthDegraded // a name conflict with another CRD
	}
	switch conds["Established"] {
	case "True":
		return HealthHealthy
	case "False":
		return HealthDegraded
	}
	return HealthHealthy // just created, no conditions yet
}

// Dangling means that a FlowSchema names a PriorityLevelConfiguration that does not exist.
func flowControlHealth(u *unstructured.Unstructured, kind string) Health {
	if kind == "FlowSchema" && crConditionStatus(u, "Dangling") == "True" {
		return HealthDegraded
	}
	return HealthHealthy
}

// An unavailable aggregated API breaks every client of its group, such as `kubectl top` and HPAs.
func apiServiceStatus(u *unstructured.Unstructured) string {
	svcName, _, _ := unstructured.NestedString(u.Object, "spec", "service", "name")
	if svcName == "" {
		return "" // a built-in group that the apiserver itself serves
	}
	backend := svcName
	if ns, _, _ := unstructured.NestedString(u.Object, "spec", "service", "namespace"); ns != "" {
		backend = ns + "/" + svcName
	}
	if crConditionStatus(u, "Available") == "False" {
		if r := crConditionReason(u, "Available"); r != "" {
			return "Unavailable · " + r
		}
		return "Unavailable"
	}
	return "→ " + backend
}
