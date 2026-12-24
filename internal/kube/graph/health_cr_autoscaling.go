package graph

// Health rule for the HorizontalPodAutoscaler (autoscaling group) — its conditions are
// AbleToScale/ScalingActive/ScalingLimited, never Ready/Available, so the generic heuristic
// can't read them.

import (
	"k8s.io/apimachinery/pkg/apis/meta/v1/unstructured"
)

// hpaHealth reads a HorizontalPodAutoscaler's conditions (AbleToScale/ScalingActive/ScalingLimited,
// never Ready/Available, so the generic heuristic called it Unknown).
func hpaHealth(u *unstructured.Unstructured) Health {
	if hpaFault(u) != "" {
		return HealthDegraded
	}
	return HealthHealthy
}

// hpaFault names the condition that makes an HPA degraded, or "". ScalingActive=False is the real
// fault — the HPA can't compute a desired replica count (usually a missing/unreadable metric), so it
// has silently stopped autoscaling; AbleToScale=False means it can't actuate a scale. ScalingLimited is
// deliberately ignored: it's True whenever the HPA sits at its min/max bound, the normal steady state.
// So is ScalingDisabled: the controller sets it while the target is scaled to zero, which kd reads as
// Healthy on the target too.
func hpaFault(u *unstructured.Unstructured) string {
	if crConditionStatus(u, "ScalingActive") == "False" && crConditionReason(u, "ScalingActive") != "ScalingDisabled" {
		return "ScalingActive"
	}
	if crConditionStatus(u, "AbleToScale") == "False" {
		return "AbleToScale"
	}
	return ""
}

// hpaConditionMessage explains a degraded HPA with the message of the condition that hpaHealth judged
// ("failed to get cpu utilization: missing request for cpu…"). It lives in neither Ready nor
// Available — the only types the generic crConditionMessage reads — so a broken autoscaler was a red
// card with no words.
func hpaConditionMessage(u *unstructured.Unstructured) string {
	return crConditionField(u, hpaFault(u), "message")
}
