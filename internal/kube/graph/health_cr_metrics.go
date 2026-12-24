package graph

import (
	"k8s.io/apimachinery/pkg/apis/meta/v1/unstructured"
)

// victoriaMetricsHealth reads updateStatus, because the operator writes no Ready condition. It writes the
// "<parent>/Applied" conditions of config CRs in the same update, so they add nothing.
func victoriaMetricsHealth(u *unstructured.Unstructured) Health {
	switch s, _, _ := unstructured.NestedString(u.Object, "status", "updateStatus"); s {
	case "operational":
		return HealthHealthy
	case "failed":
		return HealthDegraded
	case "expanding":
		return HealthProgressing
	case "paused":
		return HealthSuspended
	}
	return HealthHealthy
}
