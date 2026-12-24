package graph

// Health and status rules for Karpenter (karpenter.sh) NodeClaims — the in-flight request for a node.

import (
	"k8s.io/apimachinery/pkg/apis/meta/v1/unstructured"
)

// nodeClaimHealth reads Ready=Unknown as Progressing: Karpenter holds it there from creation until every
// lifecycle step is True, so the generic heuristic called every launching node Unknown.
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

// nodeClaimStatus names the lifecycle step an unready NodeClaim is on plus that step's reason
// ("Registering · NodeNotFound"), because Ready's own reason never says more than "ReconcilingDependents".
// Once Ready, the resolved capacity type + instance type ("spot · r5dn.large") answers the operator's
// first question about a node: how interruptible (spot vs on-demand) and how big.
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
