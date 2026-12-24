package graph

// Health rule for the VictoriaMetrics operator (operator.victoriametrics.com) — status.updateStatus
// reconcile states.

import (
	"k8s.io/apimachinery/pkg/apis/meta/v1/unstructured"
)

// victoriaMetricsHealth maps the VictoriaMetrics operator's CRs (every operator.victoriametrics.com
// kind — VMAgent/VMAlert/VMSingle runtime components AND VMRule/VMServiceScrape/VMNodeScrape config
// objects). They carry status.updateStatus (the operator's reconcile state: operational/expanding/
// failed/paused) rather than a Ready/Available condition, so the generic heuristic called every one
// "Unknown", painting a whole monitoring namespace gray (35 VMRules + a dozen scrapes on a stock
// victoria-metrics-k8s-stack). The config CRs' "<parent>/Applied" conditions need no reading: the
// operator writes updateStatus in the same update. Without one, a CR is Healthy by existence.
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
