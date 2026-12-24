package graph

import (
	"fmt"
	"strings"

	"k8s.io/apimachinery/pkg/apis/meta/v1/unstructured"
)

func policyReportHealth(u *unstructured.Unstructured) Health {
	if summaryCount(u, "fail") > 0 || summaryCount(u, "error") > 0 {
		return HealthDegraded
	}
	return HealthHealthy
}

func policyReportStatus(u *unstructured.Unstructured) string {
	var parts []string
	for _, k := range []string{"fail", "error", "warn", "pass", "skip"} {
		if c := summaryCount(u, k); c > 0 {
			parts = append(parts, fmt.Sprintf("%d %s", c, k))
		}
	}
	return strings.Join(parts, ", ")
}

// Kyverno's reports.kyverno.io has the summary under spec, and wgpolicyk8s.io has it at the top level.
func summaryCount(u *unstructured.Unstructured, key string) int64 {
	for _, base := range [][]string{{"spec", "summary", key}, {"summary", key}} {
		if v, ok := nestedNum(u.Object, base...); ok {
			return v
		}
	}
	return 0
}
