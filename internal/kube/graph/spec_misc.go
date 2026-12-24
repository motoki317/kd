package graph

// Extractors without a domain file. Prefer a new spec_<domain>.go to more code here.

import (
	"strconv"
	"strings"

	metav1 "k8s.io/apimachinery/pkg/apis/meta/v1"
	"k8s.io/apimachinery/pkg/apis/meta/v1/unstructured"
	"k8s.io/apimachinery/pkg/runtime"
)

// Other operators also define a kind named Application.
func argoApp(obj runtime.Object) *unstructured.Unstructured {
	u := asUnstructuredKind(obj, "Application")
	if u == nil || u.GroupVersionKind().Group != "argoproj.io" {
		return nil
	}
	return u
}

func argoAppDest(obj runtime.Object) string {
	u := argoApp(obj)
	if u == nil {
		return ""
	}
	ns, _, _ := unstructured.NestedString(u.Object, "spec", "destination", "namespace")
	cluster, _, _ := unstructured.NestedString(u.Object, "spec", "destination", "name")
	if cluster == "" || cluster == "in-cluster" {
		if server, _, _ := unstructured.NestedString(u.Object, "spec", "destination", "server"); server != "" && server != "https://kubernetes.default.svc" {
			cluster = strings.TrimPrefix(strings.TrimPrefix(server, "https://"), "http://")
		} else {
			cluster = ""
		}
	}
	switch {
	case cluster != "" && ns != "":
		return cluster + "/" + ns
	case cluster != "":
		return cluster
	default:
		return ns
	}
}

// argoAppRevision returns "" for a multi-source app, which has status.sync.revisions instead.
func argoAppRevision(obj runtime.Object) string {
	u := argoApp(obj)
	if u == nil {
		return ""
	}
	rev, _, _ := unstructured.NestedString(u.Object, "status", "sync", "revision")
	if len(rev) == 40 && strings.IndexFunc(rev, func(r rune) bool {
		return !(r >= '0' && r <= '9' || r >= 'a' && r <= 'f')
	}) < 0 {
		return rev[:8]
	}
	return rev
}

func priorityClassSummary(obj runtime.Object) string {
	u := asUnstructuredKind(obj, "PriorityClass")
	if u == nil {
		return ""
	}
	val, found := nestedNum(u.Object, "value")
	if !found {
		return ""
	}
	parts := []string{groupThousands(val)}
	if gd, _, _ := unstructured.NestedBool(u.Object, "globalDefault"); gd {
		parts = append(parts, "default")
	}
	if pp, _, _ := unstructured.NestedString(u.Object, "preemptionPolicy"); pp == "Never" {
		parts = append(parts, "never preempts")
	}
	return strings.Join(parts, " · ")
}

func groupThousands(n int64) string {
	s := strconv.FormatInt(n, 10)
	neg := strings.HasPrefix(s, "-")
	if neg {
		s = s[1:]
	}
	var b strings.Builder
	for i := 0; i < len(s); i++ {
		if i > 0 && (len(s)-i)%3 == 0 {
			b.WriteByte(',')
		}
		b.WriteByte(s[i])
	}
	if neg {
		return "-" + b.String()
	}
	return b.String()
}

func crdSummary(obj runtime.Object) string {
	u := asUnstructuredKind(obj, "CustomResourceDefinition")
	if u == nil {
		return ""
	}
	var parts []string
	if kind, _, _ := unstructured.NestedString(u.Object, "spec", "names", "kind"); kind != "" {
		parts = append(parts, kind)
	}
	if scope, _, _ := unstructured.NestedString(u.Object, "spec", "scope"); scope != "" {
		parts = append(parts, scope)
	}
	versions, _, _ := unstructured.NestedSlice(u.Object, "spec", "versions")
	var served []string
	for _, vi := range versions {
		v, ok := vi.(map[string]any)
		if !ok {
			continue
		}
		if on, _, _ := unstructured.NestedBool(v, "served"); on {
			if name, _, _ := unstructured.NestedString(v, "name"); name != "" {
				served = append(served, name)
			}
		}
	}
	if len(served) > 0 {
		parts = append(parts, strings.Join(served, ", "))
	}
	return strings.Join(parts, " · ")
}

func scrapeConfig(obj runtime.Object) []string {
	u := asUnstructuredKind(obj, "ServiceMonitor", "VMServiceScrape")
	if u == nil {
		return nil
	}
	target := "selects " + unstructuredSelectorSummary(u.Object, "spec", "selector")
	if names, _, _ := unstructured.NestedStringSlice(u.Object, "spec", "namespaceSelector", "matchNames"); len(names) > 0 {
		target += " in " + strings.Join(names, ", ")
	}
	out := []string{target}
	eps, _, _ := unstructured.NestedSlice(u.Object, "spec", "endpoints")
	for _, ei := range eps {
		if ep, ok := ei.(map[string]any); ok {
			out = append(out, scrapeEndpoint(ep))
		}
	}
	return out
}

// Both operators default the path to /metrics.
func scrapeEndpoint(ep map[string]any) string {
	port, _ := ep["port"].(string)
	if port == "" {
		port = intStrString(ep["targetPort"])
	}
	path, _ := ep["path"].(string)
	if path == "" {
		path = "/metrics"
	}
	row := path
	if port != "" {
		row = ":" + port + path
	}
	if iv, _ := ep["interval"].(string); iv != "" {
		row += " every " + iv
	}
	return row
}

func unstructuredSelectorSummary(obj map[string]any, fields ...string) string {
	raw, ok, _ := unstructured.NestedMap(obj, fields...)
	if !ok {
		return "all services"
	}
	var sel metav1.LabelSelector
	if err := runtime.DefaultUnstructuredConverter.FromUnstructured(raw, &sel); err != nil {
		return "all services"
	}
	if len(sel.MatchLabels) == 0 && len(sel.MatchExpressions) == 0 {
		return "all services"
	}
	return selectorSummary(&sel)
}
