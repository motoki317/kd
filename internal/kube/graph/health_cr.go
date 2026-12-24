package graph

import (
	"strings"

	"k8s.io/apimachinery/pkg/apis/meta/v1/unstructured"
)

// crHealth dispatches by API group, because many controllers write status.phase or status.health and no
// Ready condition.
func crHealth(u *unstructured.Unstructured) Health {
	gvk := u.GroupVersionKind()
	switch {
	case gvk.Group == "argoproj.io":
		return argoHealth(u, gvk.Kind)
	case strings.HasSuffix(gvk.Group, "k8s.elastic.co"):
		return eckHealth(u)
	case gvk.Group == "gateway.networking.k8s.io":
		return gatewayAPIHealth(u, gvk.Kind)
	case gvk.Group == "apiextensions.k8s.io":
		return crdHealth(u)
	case gvk.Group == "flowcontrol.apiserver.k8s.io":
		return flowControlHealth(u, gvk.Kind)
	case gvk.Group == "wgpolicyk8s.io" || gvk.Group == "reports.kyverno.io":
		return policyReportHealth(u)
	case gvk.Group == "operator.victoriametrics.com":
		return victoriaMetricsHealth(u)
	case gvk.Group == "autoscaling":
		return hpaHealth(u)
	case gvk.Group == "karpenter.sh" && gvk.Kind == "NodeClaim":
		return nodeClaimHealth(u)
	default:
		return crHealthFromConditions(u)
	}
}

func conditionStatuses(u *unstructured.Unstructured) map[string]string {
	out := map[string]string{}
	conds, _, _ := unstructured.NestedSlice(u.Object, "status", "conditions")
	for _, c := range conds {
		if m, ok := c.(map[string]any); ok {
			if typ, _ := m["type"].(string); typ != "" {
				st, _ := m["status"].(string)
				out[typ] = st
			}
		}
	}
	return out
}

// crHealthFromConditions returns Unknown when a CR has conditions but neither Ready nor Available.
func crHealthFromConditions(u *unstructured.Unstructured) Health {
	// Most CRs without conditions are config objects. One that its controller has not processed yet also
	// ends up here.
	conds, found, err := unstructured.NestedSlice(u.Object, "status", "conditions")
	if err != nil || !found || len(conds) == 0 {
		return HealthHealthy
	}
	m, ok := readyOrAvailableCondition(u)
	if !ok {
		return HealthUnknown
	}
	switch s, _ := m["status"].(string); s {
	case "True":
		return HealthHealthy
	case "False":
		return HealthDegraded
	default:
		return HealthUnknown
	}
}

// readyOrAvailableCondition selects the condition for both the health and its message, so that they
// always agree.
func readyOrAvailableCondition(u *unstructured.Unstructured) (map[string]any, bool) {
	conds, found, err := unstructured.NestedSlice(u.Object, "status", "conditions")
	if err != nil || !found {
		return nil, false
	}
	for _, c := range conds {
		m, ok := c.(map[string]any)
		if !ok {
			continue
		}
		if typ, _ := m["type"].(string); typ == "Ready" || typ == "Available" {
			return m, true
		}
	}
	return nil, false
}

func crConditionMessage(u *unstructured.Unstructured) string {
	m, ok := readyOrAvailableCondition(u)
	if !ok {
		return ""
	}
	if s, _ := m["status"].(string); s == "True" {
		return ""
	}
	msg, _ := m["message"].(string)
	return msg
}

func crStatusSummary(u *unstructured.Unstructured) string {
	if s := crKindStatus(u); s != "" {
		return s
	}
	if crHealth(u) == HealthUnknown {
		return "unknown state"
	}
	return ""
}

func crKindStatus(u *unstructured.Unstructured) string {
	gvk := u.GroupVersionKind()
	switch {
	case gvk.Group == "argoproj.io":
		switch gvk.Kind {
		case "Workflow", "Rollout":
			return crPhase(u)
		case "Application":
			// "Progressing · OutOfSync" tells a running sync from drift.
			s, _, _ := unstructured.NestedString(u.Object, "status", "health", "status")
			sync, _, _ := unstructured.NestedString(u.Object, "status", "sync", "status")
			if sync != "" && sync != "Synced" {
				if s == "" {
					return sync
				}
				return s + " · " + sync
			}
			return s
		case "CronWorkflow":
			if b, _, _ := unstructured.NestedBool(u.Object, "spec", "suspend"); b {
				return "Suspended"
			}
			return cronWorkflowSchedule(u)
		}
	case strings.HasSuffix(gvk.Group, "k8s.elastic.co"):
		// "Ready · yellow" explains why a Ready cluster is not green.
		phase := crPhase(u)
		health, _, _ := unstructured.NestedString(u.Object, "status", "health")
		switch {
		case phase != "" && health != "" && health != "green":
			return phase + " · " + health
		case phase != "":
			return phase
		default:
			return health
		}
	case gvk.Group == "gateway.networking.k8s.io":
		return gatewayStatusSummary(u, gvk.Kind)
	case gvk.Group == "wgpolicyk8s.io" || gvk.Group == "reports.kyverno.io":
		return policyReportStatus(u)
	case gvk.Group == "apiregistration.k8s.io" && gvk.Kind == "APIService":
		return apiServiceStatus(u)
	case gvk.Group == "karpenter.sh" && gvk.Kind == "NodeClaim":
		return nodeClaimStatus(u)
	case gvk.Group == "operator.victoriametrics.com":
		if s, _, _ := unstructured.NestedString(u.Object, "status", "updateStatus"); s != "" && s != "operational" {
			return s
		}
	}
	return ""
}

func crPhase(u *unstructured.Unstructured) string {
	s, _, _ := unstructured.NestedString(u.Object, "status", "phase")
	return s
}

func crConditionField(u *unstructured.Unstructured, typ, field string) string {
	conds, found, err := unstructured.NestedSlice(u.Object, "status", "conditions")
	if err != nil || !found {
		return ""
	}
	for _, c := range conds {
		m, ok := c.(map[string]any)
		if !ok {
			continue
		}
		if t, _ := m["type"].(string); t == typ {
			v, _ := m[field].(string)
			return v
		}
	}
	return ""
}

func crConditionStatus(u *unstructured.Unstructured, typ string) string {
	return crConditionField(u, typ, "status")
}

func crConditionReason(u *unstructured.Unstructured, typ string) string {
	return crConditionField(u, typ, "reason")
}
