package graph

import (
	"k8s.io/apimachinery/pkg/apis/meta/v1/unstructured"
)

func hpaHealth(u *unstructured.Unstructured) Health {
	if hpaFault(u) != "" {
		return HealthDegraded
	}
	return HealthHealthy
}

// hpaFault ignores two normal states: ScalingLimited is True whenever the HPA is at a bound, and
// ScalingDisabled is set while the target is scaled to zero.
func hpaFault(u *unstructured.Unstructured) string {
	if crConditionStatus(u, "ScalingActive") == "False" && crConditionReason(u, "ScalingActive") != "ScalingDisabled" {
		return "ScalingActive"
	}
	if crConditionStatus(u, "AbleToScale") == "False" {
		return "AbleToScale"
	}
	return ""
}

func hpaConditionMessage(u *unstructured.Unstructured) string {
	return crConditionField(u, hpaFault(u), "message")
}
