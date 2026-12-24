package graph

import (
	"k8s.io/apimachinery/pkg/apis/meta/v1/unstructured"
)

// eckHealth shows yellow as Progressing: the cluster works, but some shards have no replica.
func eckHealth(u *unstructured.Unstructured) Health {
	switch crPhase(u) {
	case "Invalid", "Stalled":
		return HealthDegraded
	case "ApplyingChanges", "MigratingData":
		return HealthProgressing
	}
	switch h, _, _ := unstructured.NestedString(u.Object, "status", "health"); h {
	case "green":
		return HealthHealthy
	case "yellow":
		return HealthProgressing
	case "red":
		return HealthDegraded
	case "unknown":
		return HealthUnknown
	default:
		return crHealthFromConditions(u)
	}
}
