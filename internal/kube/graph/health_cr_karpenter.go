package graph

import (
	"k8s.io/apimachinery/pkg/apis/meta/v1/unstructured"
)

// Karpenter keeps Ready at Unknown until every lifecycle step is True.
func nodeClaimHealth(u *unstructured.Unstructured) Health {
	if crConditionStatus(u, "Ready") == "Unknown" {
		return HealthProgressing
	}
	return crHealthFromConditions(u)
}

// nodeClaimSteps are the conditions Ready depends on, in lifecycle order.
var nodeClaimSteps = []struct{ condition, doing string }{
	{"Launched", "Launching"},
	{"Registered", "Registering"},
	{"Initialized", "Initializing"},
}

// nodeClaimStatus reads the reason of the current step, because Ready's own reason names no step.
func nodeClaimStatus(u *unstructured.Unstructured) string {
	if ready := crConditionStatus(u, "Ready"); ready == "False" || ready == "Unknown" {
		for _, step := range nodeClaimSteps {
			if crConditionStatus(u, step.condition) == "True" {
				continue
			}
			// AwaitingReconciliation is Karpenter's placeholder before the step has anything to report.
			if r := crConditionReason(u, step.condition); r != "" && r != "AwaitingReconciliation" {
				return step.doing + " · " + r
			}
			return step.doing
		}
		return "NotReady"
	}
	labels := u.GetLabels()
	capType, instType := labels["karpenter.sh/capacity-type"], labels["node.kubernetes.io/instance-type"]
	switch {
	case capType != "" && instType != "":
		return capType + " · " + instType
	case instType != "":
		return instType
	default:
		return capType
	}
}
