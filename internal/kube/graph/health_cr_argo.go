package graph

import (
	"strings"

	"k8s.io/apimachinery/pkg/apis/meta/v1/unstructured"
)

// argoWorkflowMessage finds the failed step's own error in status.nodes, because status.message names
// only a child node ("child 'wf-3628068524' failed"). It returns "" when the nodes are offloaded or
// compressed.
func argoWorkflowMessage(u *unstructured.Unstructured) string {
	gvk := u.GroupVersionKind()
	if gvk.Group != "argoproj.io" || gvk.Kind != "Workflow" {
		return ""
	}
	// NestedMap would deep-copy every step of a large workflow on each rebuild.
	field, _, _ := unstructured.NestedFieldNoCopy(u.Object, "status", "nodes")
	nodes, _ := field.(map[string]any)
	var best *argoFailureCand
	for _, raw := range nodes {
		n, ok := raw.(map[string]any)
		if !ok {
			continue
		}
		if p, _ := n["phase"].(string); p != "Failed" && p != "Error" {
			continue
		}
		msg, _ := n["message"].(string)
		msg = strings.TrimSpace(msg)
		// A parent node only forwards its child's failure.
		if msg == "" || strings.HasPrefix(msg, "child '") {
			continue
		}
		text := msg
		if display, _ := n["displayName"].(string); display != "" {
			text = display + ": " + msg
		}
		// Exit handlers and hooks run after the real failure, with names like "<wf>.onExit…" and
		// "<wf>.hooks.…".
		nodeName, _ := n["name"].(string)
		isHook := strings.Contains(nodeName, ".onExit") || strings.Contains(nodeName, ".hooks.")
		fin, _ := n["finishedAt"].(string)
		c := argoFailureCand{text: text, isPod: n["type"] == "Pod", isHook: isHook, finished: fin}
		if best == nil || moreRelevantFailure(c, *best) {
			cc := c
			best = &cc
		}
	}
	if best == nil {
		return ""
	}
	return best.text
}

type argoFailureCand struct {
	text     string
	isPod    bool
	isHook   bool
	finished string
}

// moreRelevantFailure ends with the text order, because map iteration order is random.
func moreRelevantFailure(a, b argoFailureCand) bool {
	if a.isHook != b.isHook {
		return !a.isHook
	}
	if a.isPod != b.isPod {
		return a.isPod
	}
	if a.finished != b.finished {
		return a.finished > b.finished
	}
	return a.text < b.text
}

func argoHealth(u *unstructured.Unstructured, kind string) Health {
	switch kind {
	case "Workflow":
		// An empty phase means that the Workflow is not scheduled yet.
		switch crPhase(u) {
		case "Succeeded":
			return HealthHealthy
		case "Failed", "Error":
			return HealthDegraded
		case "Running", "Pending":
			return HealthProgressing
		default:
			return HealthUnknown
		}
	case "Rollout":
		// Paused is a canary or blue-green gate, not a fault.
		switch crPhase(u) {
		case "Healthy":
			return HealthHealthy
		case "Degraded":
			return HealthDegraded
		case "Paused":
			return HealthSuspended
		case "Progressing":
			return HealthProgressing
		default:
			return HealthUnknown
		}
	case "Application":
		// Missing means that the live resource is gone.
		switch s, _, _ := unstructured.NestedString(u.Object, "status", "health", "status"); s {
		case "Healthy":
			return HealthHealthy
		case "Progressing":
			return HealthProgressing
		case "Suspended":
			return HealthSuspended
		case "Degraded", "Missing":
			return HealthDegraded
		default:
			return HealthUnknown
		}
	case "CronWorkflow":
		if b, _, _ := unstructured.NestedBool(u.Object, "spec", "suspend"); b {
			return HealthSuspended
		}
		// The last scheduled run could not be created.
		if crConditionStatus(u, "SubmissionError") == "True" {
			return HealthDegraded
		}
		return HealthHealthy
	case "ApplicationSet":
		// After a failed generation, the child Applications are stale or missing.
		if crConditionStatus(u, "ErrorOccurred") == "True" {
			return HealthDegraded
		}
		return HealthHealthy
	default:
		return crHealthFromConditions(u)
	}
}
