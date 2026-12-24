package graph

import (
	"testing"

	"k8s.io/apimachinery/pkg/apis/meta/v1/unstructured"
)

func cr(apiVersion, kind string, status map[string]any) *unstructured.Unstructured {
	obj := map[string]any{
		"apiVersion": apiVersion,
		"kind":       kind,
		"metadata":   map[string]any{"name": "x"},
	}
	if status != nil {
		obj["status"] = status
	}
	return &unstructured.Unstructured{Object: obj}
}

func conds(cs ...map[string]any) []any {
	out := make([]any, len(cs))
	for i, c := range cs {
		out[i] = c
	}
	return out
}

func cond(typ, status string) map[string]any {
	return map[string]any{"type": typ, "status": status}
}

func TestCRStatusUnknownHint(t *testing.T) {
	uninterpretable := cr("example.com/v1", "Widget", map[string]any{
		"conditions": conds(cond("Reconciled", "True")),
	})
	if got := statusSummary(uninterpretable); got != "unknown state" {
		t.Errorf("statusSummary(Unknown CR) = %q, want \"unknown state\"", got)
	}
	healthyByExistence := cr("example.com/v1", "Widget", nil)
	if got := statusSummary(healthyByExistence); got != "" {
		t.Errorf("statusSummary(healthy-by-existence CR) = %q, want \"\"", got)
	}
}

func TestCRHealthFromConditions(t *testing.T) {
	tests := []struct {
		name string
		in   *unstructured.Unstructured
		want Health
	}{
		{"ready true → Healthy", cr("example.com/v1", "Widget", map[string]any{"conditions": conds(cond("Ready", "True"))}), HealthHealthy},
		{"available true → Healthy", cr("example.com/v1", "Widget", map[string]any{"conditions": conds(cond("Available", "True"))}), HealthHealthy},
		{"ready false → Degraded", cr("example.com/v1", "Widget", map[string]any{"conditions": conds(cond("Ready", "False"))}), HealthDegraded},
		{"available false → Degraded", cr("example.com/v1", "Widget", map[string]any{"conditions": conds(cond("Available", "False"))}), HealthDegraded},
		{"ready unknown → Unknown", cr("example.com/v1", "Widget", map[string]any{"conditions": conds(cond("Ready", "Unknown"))}), HealthUnknown},
		{"no conditions field → Healthy", cr("example.com/v1", "Widget", nil), HealthHealthy},
		{"empty conditions → Healthy", cr("example.com/v1", "Widget", map[string]any{"conditions": conds()}), HealthHealthy},
		{"only foreign conditions → Unknown", cr("example.com/v1", "Widget", map[string]any{"conditions": conds(cond("Reconciled", "True"))}), HealthUnknown},
		{"first matching wins (Ready true over Available false)",
			cr("example.com/v1", "Widget", map[string]any{"conditions": conds(cond("Ready", "True"), cond("Available", "False"))}), HealthHealthy},
	}
	for _, tc := range tests {
		t.Run(tc.name, func(t *testing.T) {
			if got := health(tc.in); got != tc.want {
				t.Errorf("health(CR) = %q, want %q", got, tc.want)
			}
		})
	}
}

func TestCRConditionMessage(t *testing.T) {
	condM := func(typ, status, msg string) map[string]any {
		return map[string]any{"type": typ, "status": status, "message": msg}
	}
	degraded := cr("cert-manager.io/v1", "Certificate", map[string]any{
		"conditions": conds(condM("Ready", "False", "Issuing certificate as Secret does not exist")),
	})
	if got := statusMessage(degraded, HealthDegraded); got != "Issuing certificate as Secret does not exist" {
		t.Errorf("statusMessage(degraded CR) = %q, want the condition message", got)
	}
	both := cr("example.com/v1", "Widget", map[string]any{
		"message":    "top-level reason",
		"conditions": conds(condM("Ready", "False", "condition reason")),
	})
	if got := statusMessage(both, HealthDegraded); got != "top-level reason" {
		t.Errorf("statusMessage = %q, want the top-level status.message to win", got)
	}
	ready := cr("example.com/v1", "Widget", map[string]any{"conditions": conds(condM("Ready", "True", "all good"))})
	if got := statusMessage(ready, HealthDegraded); got != "" {
		t.Errorf("statusMessage(True condition) = %q, want empty", got)
	}
	if got := statusMessage(degraded, HealthHealthy); got != "" {
		t.Errorf("statusMessage(healthy) = %q, want empty (the early-return guard)", got)
	}
}

// The DAG node and the step node both forward the failure of the Pod leaf.
func TestArgoWorkflowMessage(t *testing.T) {
	node := func(typ, phase, name, msg, fin string) map[string]any {
		return map[string]any{"type": typ, "phase": phase, "displayName": name, "message": msg, "finishedAt": fin}
	}
	// Argo marks exit handlers and hooks in name (".onExit", ".hooks."), not in displayName.
	nodeN := func(typ, phase, display, name, msg, fin string) map[string]any {
		return map[string]any{"type": typ, "phase": phase, "displayName": display, "name": name, "message": msg, "finishedAt": fin}
	}
	const ver = "argoproj.io/v1alpha1"
	withLeaf := cr(ver, "Workflow", map[string]any{
		"phase":   "Failed",
		"message": "child 'wf-3628068524' failed",
		"nodes": map[string]any{
			"wf-root":       node("DAG", "Failed", "wf", "child 'wf-3628068524' failed", "2026-06-06T01:00:05Z"),
			"wf-1111111111": node("StepGroup", "Failed", "[0]", "child 'wf-3628068524' failed", "2026-06-06T01:00:04Z"),
			"wf-3628068524": node("Pod", "Failed", "migrate-dry-run", "main: Error (exit code 1)", "2026-06-06T01:00:03Z"),
			"wf-notify":     node("Pod", "Succeeded", "notify", "", "2026-06-06T01:00:06Z"),
		},
	})
	if got := statusMessage(withLeaf, HealthDegraded); got != "migrate-dry-run: main: Error (exit code 1)" {
		t.Errorf("statusMessage = %q, want the failed Pod leaf's error, not the child pointer", got)
	}
	podOverStep := cr(ver, "Workflow", map[string]any{
		"phase":   "Failed",
		"message": "child 'wf-pod' failed",
		"nodes": map[string]any{
			"wf-retry": node("Retry", "Failed", "build", "No more retries left", "2026-06-06T01:00:09Z"),
			"wf-pod":   node("Pod", "Failed", "compile", "exec format error", "2026-06-06T01:00:08Z"),
		},
	})
	if got := statusMessage(podOverStep, HealthDegraded); got != "compile: exec format error" {
		t.Errorf("statusMessage = %q, want the Pod leaf over the parent step", got)
	}
	// The failing notifier finishes after the step that it reports on.
	hookAfterMain := cr(ver, "Workflow", map[string]any{
		"phase":   "Failed",
		"message": "child 'wf-main' failed",
		"nodes": map[string]any{
			"wf-main":   nodeN("Pod", "Failed", "auth-sync-apply", "wf.auth-sync-apply", "main: Error (exit code 1)", "2026-06-06T01:00:39Z"),
			"wf-notify": nodeN("Pod", "Error", "notify", "wf.onExit[0].notify", "wait: Error (exit code 64): workflowtaskresults.argoproj.io is forbidden", "2026-06-06T01:00:58Z"),
		},
	})
	if got := statusMessage(hookAfterMain, HealthDegraded); got != "auth-sync-apply: main: Error (exit code 1)" {
		t.Errorf("statusMessage = %q, want the primary step's error, not the later onExit hook's", got)
	}
	// An offloaded or compressed status has no nodes.
	noLeaf := cr(ver, "Workflow", map[string]any{
		"phase":   "Failed",
		"message": "Workflow operation error: timed out",
		"nodes":   map[string]any{"wf-root": node("DAG", "Failed", "wf", "child 'x' failed", "")},
	})
	if got := statusMessage(noLeaf, HealthDegraded); got != "Workflow operation error: timed out" {
		t.Errorf("statusMessage = %q, want the top-level message when no leaf error exists", got)
	}
	other := cr("example.com/v1", "Widget", map[string]any{"message": "top-level reason"})
	if got := statusMessage(other, HealthDegraded); got != "top-level reason" {
		t.Errorf("statusMessage(non-Workflow) = %q, want the top-level message unchanged", got)
	}
}

func TestPolicyReportHealth(t *testing.T) {
	// Kyverno has the summary under spec, wgpolicyk8s.io at the top level.
	report := func(group string, summary map[string]any) *unstructured.Unstructured {
		obj := map[string]any{
			"apiVersion": group + "/v1", "kind": "EphemeralReport",
			"metadata": map[string]any{"name": "r"},
		}
		if group == "reports.kyverno.io" {
			obj["spec"] = map[string]any{"summary": summary}
		} else {
			obj["summary"] = summary
		}
		return &unstructured.Unstructured{Object: obj}
	}
	clean := report("reports.kyverno.io", map[string]any{"pass": int64(0), "fail": int64(0), "skip": int64(1)})
	if got := health(clean); got != HealthHealthy {
		t.Errorf("clean report health = %q, want Healthy", got)
	}
	if got := statusSummary(clean); got != "1 skip" {
		t.Errorf("clean report status = %q, want \"1 skip\"", got)
	}
	failing := report("wgpolicyk8s.io", map[string]any{"pass": int64(3), "fail": int64(2), "skip": int64(0)})
	if got := health(failing); got != HealthDegraded {
		t.Errorf("failing report health = %q, want Degraded", got)
	}
	if got := statusSummary(failing); got != "2 fail, 3 pass" {
		t.Errorf("failing report status = %q, want \"2 fail, 3 pass\"", got)
	}
	errored := report("reports.kyverno.io", map[string]any{"error": int64(1)})
	if got := health(errored); got != HealthDegraded {
		t.Errorf("errored report health = %q, want Degraded", got)
	}
	// JSON numbers can decode as float64.
	floatCounts := report("reports.kyverno.io", map[string]any{"fail": float64(2), "pass": float64(3)})
	if got := health(floatCounts); got != HealthDegraded {
		t.Errorf("float64-count report health = %q, want Degraded", got)
	}
	if got := statusSummary(floatCounts); got != "2 fail, 3 pass" {
		t.Errorf("float64-count report status = %q, want \"2 fail, 3 pass\"", got)
	}
}

func TestCRDHealth(t *testing.T) {
	const g = "apiextensions.k8s.io/v1"
	established := cr(g, "CustomResourceDefinition", map[string]any{"conditions": conds(cond("Established", "True"), cond("NamesAccepted", "True"))})
	if got := health(established); got != HealthHealthy {
		t.Errorf("established CRD health = %q, want Healthy", got)
	}
	nameConflict := cr(g, "CustomResourceDefinition", map[string]any{"conditions": conds(cond("Established", "True"), cond("NamesAccepted", "False"))})
	if got := health(nameConflict); got != HealthDegraded {
		t.Errorf("name-conflict CRD health = %q, want Degraded", got)
	}
	notEstablished := cr(g, "CustomResourceDefinition", map[string]any{"conditions": conds(cond("Established", "False"), cond("NamesAccepted", "True"))})
	if got := health(notEstablished); got != HealthDegraded {
		t.Errorf("not-established CRD health = %q, want Degraded", got)
	}
	fresh := cr(g, "CustomResourceDefinition", nil)
	if got := health(fresh); got != HealthHealthy {
		t.Errorf("condition-less CRD health = %q, want Healthy (existence)", got)
	}
}

func TestFlowControlHealth(t *testing.T) {
	const g = "flowcontrol.apiserver.k8s.io/v1"
	ok := cr(g, "FlowSchema", map[string]any{"conditions": conds(cond("Dangling", "False"))})
	if got := health(ok); got != HealthHealthy {
		t.Errorf("non-dangling FlowSchema health = %q, want Healthy", got)
	}
	dangling := cr(g, "FlowSchema", map[string]any{"conditions": conds(cond("Dangling", "True"))})
	if got := health(dangling); got != HealthDegraded {
		t.Errorf("dangling FlowSchema health = %q, want Degraded", got)
	}
	plc := cr(g, "PriorityLevelConfiguration", nil)
	if got := health(plc); got != HealthHealthy {
		t.Errorf("PriorityLevelConfiguration health = %q, want Healthy", got)
	}
}

func TestArgoWorkflowHealth(t *testing.T) {
	wf := func(phase string) *unstructured.Unstructured {
		st := map[string]any{}
		if phase != "" {
			st["phase"] = phase
		}
		return cr("argoproj.io/v1alpha1", "Workflow", st)
	}
	tests := []struct {
		phase string
		want  Health
		text  string
	}{
		{"Succeeded", HealthHealthy, "Succeeded"},
		{"Failed", HealthDegraded, "Failed"},
		{"Error", HealthDegraded, "Error"},
		{"Running", HealthProgressing, "Running"},
		{"Pending", HealthProgressing, "Pending"},
		{"", HealthUnknown, "unknown state"},
	}
	for _, tc := range tests {
		t.Run(tc.phase, func(t *testing.T) {
			if got := health(wf(tc.phase)); got != tc.want {
				t.Errorf("health(Workflow phase=%q) = %q, want %q", tc.phase, got, tc.want)
			}
			if got := statusSummary(wf(tc.phase)); got != tc.text {
				t.Errorf("statusSummary(Workflow phase=%q) = %q, want %q", tc.phase, got, tc.text)
			}
		})
	}
}

func TestArgoCronWorkflowHealth(t *testing.T) {
	suspended := &unstructured.Unstructured{Object: map[string]any{
		"apiVersion": "argoproj.io/v1alpha1", "kind": "CronWorkflow",
		"metadata": map[string]any{"name": "c"},
		"spec":     map[string]any{"suspend": true},
	}}
	if got := health(suspended); got != HealthSuspended {
		t.Errorf("suspended CronWorkflow = %q, want Suspended", got)
	}
	if got := statusSummary(suspended); got != "Suspended" {
		t.Errorf("suspended CronWorkflow status = %q, want Suspended", got)
	}
	submErr := cr("argoproj.io/v1alpha1", "CronWorkflow", map[string]any{"conditions": conds(cond("SubmissionError", "True"))})
	if got := health(submErr); got != HealthDegraded {
		t.Errorf("CronWorkflow w/ SubmissionError = %q, want Degraded", got)
	}
	healthy := cr("argoproj.io/v1alpha1", "CronWorkflow", nil)
	if got := health(healthy); got != HealthHealthy {
		t.Errorf("plain CronWorkflow = %q, want Healthy", got)
	}
}

func TestCronWorkflowScheduleAndLastRun(t *testing.T) {
	cw := func(spec, status map[string]any) *unstructured.Unstructured {
		return &unstructured.Unstructured{Object: map[string]any{
			"apiVersion": "argoproj.io/v1alpha1", "kind": "CronWorkflow",
			"metadata": map[string]any{"name": "c"},
			"spec":     spec, "status": status,
		}}
	}
	v3 := cw(
		map[string]any{"schedules": []any{"0 5 * * *"}, "timezone": "Asia/Tokyo"},
		map[string]any{"lastScheduledTime": "2026-06-06T00:00:00Z"},
	)
	if got, want := statusSummary(v3), "0 5 * * * (Asia/Tokyo)"; got != want {
		t.Errorf("CronWorkflow status = %q, want the schedule %q", got, want)
	}
	if got, want := cronLastRun(v3), "2026-06-06T00:00:00Z"; got != want {
		t.Errorf("cronLastRun(CronWorkflow) = %q, want %q", got, want)
	}
	v2 := cw(map[string]any{"schedule": "*/15 * * * *"}, nil)
	if got, want := statusSummary(v2), "*/15 * * * *"; got != want {
		t.Errorf("CronWorkflow (singular schedule) status = %q, want %q", got, want)
	}
	susp := cw(map[string]any{"schedules": []any{"0 5 * * *"}, "suspend": true}, nil)
	if got := statusSummary(susp); got != "Suspended" {
		t.Errorf("suspended CronWorkflow status = %q, want Suspended", got)
	}
}

func TestArgoRolloutHealth(t *testing.T) {
	tests := map[string]Health{
		"Healthy": HealthHealthy, "Degraded": HealthDegraded,
		"Progressing": HealthProgressing, "Paused": HealthSuspended,
	}
	for phase, want := range tests {
		r := cr("argoproj.io/v1alpha1", "Rollout", map[string]any{"phase": phase})
		if got := health(r); got != want {
			t.Errorf("health(Rollout phase=%q) = %q, want %q", phase, got, want)
		}
	}
}

func TestArgoCDApplicationHealth(t *testing.T) {
	app := func(h string) *unstructured.Unstructured {
		return cr("argoproj.io/v1alpha1", "Application", map[string]any{
			"health": map[string]any{"status": h},
		})
	}
	tests := map[string]Health{
		"Healthy": HealthHealthy, "Progressing": HealthProgressing,
		"Suspended": HealthSuspended, "Degraded": HealthDegraded, "Missing": HealthDegraded,
	}
	for h, want := range tests {
		if got := health(app(h)); got != want {
			t.Errorf("health(Application health=%q) = %q, want %q", h, got, want)
		}
	}
	if got := statusSummary(app("Degraded")); got != "Degraded" {
		t.Errorf("Application status = %q, want Degraded", got)
	}
	paired := cr("argoproj.io/v1alpha1", "Application", map[string]any{
		"health": map[string]any{"status": "Progressing"},
		"sync":   map[string]any{"status": "OutOfSync"},
	})
	if got := statusSummary(paired); got != "Progressing · OutOfSync" {
		t.Errorf("Application paired status = %q, want \"Progressing · OutOfSync\"", got)
	}
	synced := cr("argoproj.io/v1alpha1", "Application", map[string]any{
		"health": map[string]any{"status": "Healthy"},
		"sync":   map[string]any{"status": "Synced"},
	})
	if got := statusSummary(synced); got != "Healthy" {
		t.Errorf("Application synced status = %q, want \"Healthy\"", got)
	}
}

// A single-node Elasticsearch is Ready but yellow, because its replicas stay unassigned.
func TestECKHealth(t *testing.T) {
	es := func(phase, hlth string) *unstructured.Unstructured {
		st := map[string]any{}
		if phase != "" {
			st["phase"] = phase
		}
		if hlth != "" {
			st["health"] = hlth
		}
		return cr("elasticsearch.k8s.elastic.co/v1", "Elasticsearch", st)
	}
	tests := []struct {
		name        string
		phase, hlth string
		want        Health
		text        string
	}{
		{"ready green", "Ready", "green", HealthHealthy, "Ready"},
		{"ready yellow", "Ready", "yellow", HealthProgressing, "Ready · yellow"},
		{"ready red", "Ready", "red", HealthDegraded, "Ready · red"},
		{"applying changes", "ApplyingChanges", "green", HealthProgressing, "ApplyingChanges"},
		{"migrating data", "MigratingData", "yellow", HealthProgressing, "MigratingData · yellow"},
		{"invalid", "Invalid", "red", HealthDegraded, "Invalid · red"},
		{"stalled", "Stalled", "yellow", HealthDegraded, "Stalled · yellow"},
		{"unknown health", "", "unknown", HealthUnknown, "unknown"},
	}
	for _, tc := range tests {
		t.Run(tc.name, func(t *testing.T) {
			if got := health(es(tc.phase, tc.hlth)); got != tc.want {
				t.Errorf("health = %q, want %q", got, tc.want)
			}
			if got := statusSummary(es(tc.phase, tc.hlth)); got != tc.text {
				t.Errorf("status = %q, want %q", got, tc.text)
			}
		})
	}
	kib := cr("kibana.k8s.elastic.co/v1", "Kibana", map[string]any{"health": "green"})
	if got := health(kib); got != HealthHealthy {
		t.Errorf("health(Kibana green) = %q, want Healthy", got)
	}
	if got := statusSummary(kib); got != "green" {
		t.Errorf("status(Kibana green) = %q, want green", got)
	}
	autoscaler := cr("autoscaling.k8s.elastic.co/v1alpha1", "ElasticsearchAutoscaler", nil)
	if got := health(autoscaler); got != HealthHealthy {
		t.Errorf("health(autoscaler, no status) = %q, want Healthy", got)
	}
}

func TestGatewayHealth(t *testing.T) {
	gw := func(cs ...map[string]any) *unstructured.Unstructured {
		return cr("gateway.networking.k8s.io/v1", "Gateway", map[string]any{"conditions": conds(cs...)})
	}
	tests := []struct {
		name string
		in   *unstructured.Unstructured
		want Health
		text string
	}{
		{"programmed", gw(cond("Accepted", "True"), cond("Programmed", "True")), HealthHealthy, "Programmed"},
		{"rejected", gw(cond("Accepted", "False")), HealthDegraded, "Rejected"},
		{"not programmed", gw(cond("Accepted", "True"), cond("Programmed", "False")), HealthDegraded, "Not Programmed"},
		{"accepted, programming", gw(cond("Accepted", "True")), HealthProgressing, ""},
	}
	for _, tc := range tests {
		t.Run(tc.name, func(t *testing.T) {
			if got := health(tc.in); got != tc.want {
				t.Errorf("health = %q, want %q", got, tc.want)
			}
			if got := statusSummary(tc.in); got != tc.text {
				t.Errorf("status = %q, want %q", got, tc.text)
			}
		})
	}
}

func TestGatewayClassHealth(t *testing.T) {
	gc := func(status string) *unstructured.Unstructured {
		st := map[string]any{}
		if status != "" {
			st["conditions"] = conds(cond("Accepted", status))
		}
		return cr("gateway.networking.k8s.io/v1", "GatewayClass", st)
	}
	if got := health(gc("True")); got != HealthHealthy {
		t.Errorf("GatewayClass Accepted=True = %q, want Healthy", got)
	}
	if got := statusSummary(gc("True")); got != "Accepted" {
		t.Errorf("GatewayClass Accepted=True status = %q, want Accepted", got)
	}
	if got := health(gc("False")); got != HealthDegraded {
		t.Errorf("GatewayClass Accepted=False = %q, want Degraded", got)
	}
	if got := statusSummary(gc("False")); got != "Rejected" {
		t.Errorf("GatewayClass Accepted=False status = %q, want Rejected", got)
	}
	if got := health(gc("")); got != HealthUnknown {
		t.Errorf("GatewayClass no condition = %q, want Unknown", got)
	}
}

func TestGatewayRouteHealth(t *testing.T) {
	route := func(parents ...any) *unstructured.Unstructured {
		st := map[string]any{}
		if parents != nil {
			st["parents"] = parents
		}
		return cr("gateway.networking.k8s.io/v1", "HTTPRoute", st)
	}
	parent := func(cs ...map[string]any) map[string]any {
		return map[string]any{"conditions": conds(cs...)}
	}

	accepted := route(parent(cond("Accepted", "True"), cond("ResolvedRefs", "True")))
	if got := health(accepted); got != HealthHealthy {
		t.Errorf("accepted route = %q, want Healthy", got)
	}
	if got := statusSummary(accepted); got != "Accepted" {
		t.Errorf("accepted route status = %q, want Accepted", got)
	}
	badRef := route(parent(cond("Accepted", "True"), cond("ResolvedRefs", "False")))
	if got := health(badRef); got != HealthDegraded {
		t.Errorf("route w/ unresolved ref = %q, want Degraded", got)
	}
	if got := statusSummary(badRef); got != "Ref error" {
		t.Errorf("bad-ref route status = %q, want \"Ref error\"", got)
	}
	notAccepted := route(parent(cond("Accepted", "False")))
	if got := health(notAccepted); got != HealthDegraded {
		t.Errorf("not-accepted route = %q, want Degraded", got)
	}
	partial := route(parent(cond("Accepted", "True"), cond("ResolvedRefs", "True"), cond("PartiallyInvalid", "True")))
	if got := health(partial); got != HealthDegraded {
		t.Errorf("partially-invalid route = %q, want Degraded", got)
	}
	mixed := route(
		parent(cond("Accepted", "True"), cond("ResolvedRefs", "True")),
		parent(cond("Accepted", "False")),
	)
	if got := health(mixed); got != HealthDegraded {
		t.Errorf("mixed-parent route = %q, want Degraded", got)
	}
	attaching := route()
	if got := health(attaching); got != HealthProgressing {
		t.Errorf("no-parent route = %q, want Progressing", got)
	}
	if got := statusSummary(attaching); got != "Attaching" {
		t.Errorf("attaching route status = %q, want Attaching", got)
	}
}

func TestTraefikNoStatusHealthy(t *testing.T) {
	for _, kind := range []string{"IngressRoute", "Middleware", "TraefikService"} {
		ir := cr("traefik.io/v1alpha1", kind, nil)
		if got := health(ir); got != HealthHealthy {
			t.Errorf("health(%s, no status) = %q, want Healthy", kind, got)
		}
		if got := statusSummary(ir); got != "" {
			t.Errorf("statusSummary(%s) = %q, want \"\"", kind, got)
		}
	}
}

func TestAPIServiceStatus(t *testing.T) {
	apiSvc := func(spec map[string]any, status map[string]any) *unstructured.Unstructured {
		obj := map[string]any{
			"apiVersion": "apiregistration.k8s.io/v1",
			"kind":       "APIService",
			"metadata":   map[string]any{"name": "v1beta1.metrics.k8s.io"},
		}
		if spec != nil {
			obj["spec"] = spec
		}
		if status != nil {
			obj["status"] = status
		}
		return &unstructured.Unstructured{Object: obj}
	}
	svc := map[string]any{"service": map[string]any{"namespace": "metrics-server", "name": "metrics-server"}}
	available := map[string]any{"conditions": conds(map[string]any{"type": "Available", "status": "True", "reason": "Passed"})}
	broken := map[string]any{"conditions": conds(map[string]any{"type": "Available", "status": "False", "reason": "FailedDiscoveryCheck"})}

	if got := statusSummary(apiSvc(svc, available)); got != "→ metrics-server/metrics-server" {
		t.Errorf("available aggregated APIService = %q, want backing service", got)
	}
	if got, want := statusSummary(apiSvc(svc, broken)), "Unavailable · FailedDiscoveryCheck"; got != want {
		t.Errorf("unavailable APIService = %q, want %q", got, want)
	}
	if got := health(apiSvc(svc, broken)); got != HealthDegraded {
		t.Errorf("unavailable APIService health = %q, want Degraded", got)
	}
	// The apiserver serves a built-in group itself, so its APIService has no spec.service.
	local := apiSvc(nil, nil)
	if got := statusSummary(local); got != "" {
		t.Errorf("local APIService status = %q, want \"\"", got)
	}
	if got := health(local); got != HealthHealthy {
		t.Errorf("local APIService health = %q, want Healthy", got)
	}
}

func TestNodeClaim(t *testing.T) {
	step := func(typ, status, reason string) map[string]any {
		return map[string]any{"type": typ, "status": status, "reason": reason}
	}
	launched, registered := step("Launched", "True", "Launched"), step("Registered", "True", "Registered")
	notInitialized := step("Initialized", "Unknown", "AwaitingReconciliation")
	pending := step("Ready", "Unknown", "ReconcilingDependents")
	for name, tc := range map[string]struct {
		conds      []any
		wantHealth Health
		wantStatus string
	}{
		"just created": {conds(step("Launched", "Unknown", "AwaitingReconciliation"),
			step("Registered", "Unknown", "AwaitingReconciliation"), notInitialized, pending), HealthProgressing, "Launching"},
		"launch retried": {conds(step("Launched", "Unknown", "LaunchFailed"),
			step("Registered", "Unknown", "AwaitingReconciliation"), notInitialized, pending), HealthProgressing, "Launching · LaunchFailed"},
		"waiting for the node": {conds(launched, step("Registered", "Unknown", "NodeNotFound"), notInitialized, pending),
			HealthProgressing, "Registering · NodeNotFound"},
		"node not ready": {conds(launched, registered, step("Initialized", "Unknown", "NodeNotReady"), pending),
			HealthProgressing, "Initializing · NodeNotReady"},
		"registration failed": {conds(launched, step("Registered", "False", "MultipleNodesFound"), notInitialized,
			step("Ready", "False", "UnhealthyDependents")), HealthDegraded, "Registering · MultipleNodesFound"},
		"ready": {conds(launched, registered, step("Initialized", "True", "Initialized"), step("Ready", "True", "Ready")),
			HealthHealthy, "spot · r5dn.large"},
	} {
		// Karpenter writes the labels at launch, well before the claim is Ready.
		u := cr("karpenter.sh/v1", "NodeClaim", map[string]any{"conditions": tc.conds})
		u.SetLabels(map[string]string{"karpenter.sh/capacity-type": "spot", "node.kubernetes.io/instance-type": "r5dn.large"})
		if got := health(u); got != tc.wantHealth {
			t.Errorf("%s: health = %q, want %q", name, got, tc.wantHealth)
		}
		if got := statusSummary(u); got != tc.wantStatus {
			t.Errorf("%s: status = %q, want %q", name, got, tc.wantStatus)
		}
	}
}

func TestVictoriaMetricsHealth(t *testing.T) {
	vm := func(kind string, status map[string]any) *unstructured.Unstructured {
		return &unstructured.Unstructured{Object: map[string]any{
			"apiVersion": "operator.victoriametrics.com/v1beta1",
			"kind":       kind,
			"metadata":   map[string]any{"name": "x"},
			"status":     status,
		}}
	}
	op := vm("VMAgent", map[string]any{"updateStatus": "operational"})
	if got := health(op); got != HealthHealthy {
		t.Errorf("operational VMAgent = %q, want Healthy", got)
	}
	if got := statusSummary(op); got != "" {
		t.Errorf("operational VMAgent status = %q, want silent", got)
	}
	if got := health(vm("VMAgent", map[string]any{"updateStatus": "expanding"})); got != HealthProgressing {
		t.Errorf("expanding VMAgent = %q, want Progressing", got)
	}
	if got := statusSummary(vm("VMAgent", map[string]any{"updateStatus": "expanding"})); got != "expanding" {
		t.Errorf("expanding VMAgent status = %q, want \"expanding\"", got)
	}
	if got := health(vm("VMSingle", map[string]any{"updateStatus": "failed"})); got != HealthDegraded {
		t.Errorf("failed VMSingle = %q, want Degraded", got)
	}
}

func TestHPAHealth(t *testing.T) {
	hpa := func(cs ...map[string]any) *unstructured.Unstructured {
		return &unstructured.Unstructured{Object: map[string]any{
			"apiVersion": "autoscaling/v2", "kind": "HorizontalPodAutoscaler",
			"metadata": map[string]any{"name": "x"},
			"status":   map[string]any{"conditions": conds(cs...)},
		}}
	}
	atBound := hpa(
		map[string]any{"type": "AbleToScale", "status": "True"},
		map[string]any{"type": "ScalingActive", "status": "True"},
		map[string]any{"type": "ScalingLimited", "status": "True"},
	)
	if got := health(atBound); got != HealthHealthy {
		t.Errorf("at-bound HPA = %q, want Healthy", got)
	}
	noMetrics := hpa(map[string]any{"type": "ScalingActive", "status": "False", "reason": "FailedGetResourceMetric"})
	if got := health(noMetrics); got != HealthDegraded {
		t.Errorf("metric-less HPA = %q, want Degraded", got)
	}
	disabled := map[string]any{"type": "ScalingActive", "status": "False", "reason": "ScalingDisabled",
		"message": "scaling is disabled since the replica count of the target is zero"}
	if got := health(hpa(map[string]any{"type": "AbleToScale", "status": "True"}, disabled)); got != HealthHealthy {
		t.Errorf("HPA of a target scaled to zero = %q, want Healthy", got)
	}
	noScale := hpa(disabled, map[string]any{"type": "AbleToScale", "status": "False", "reason": "FailedGetScale", "message": "no scale subresource"})
	if h := health(noScale); h != HealthDegraded || statusMessage(noScale, h) != "no scale subresource" {
		t.Errorf("unscalable HPA = %q/%q, want Degraded/\"no scale subresource\"", h, statusMessage(noScale, h))
	}
}

func TestApplicationSetHealth(t *testing.T) {
	appset := func(errStatus string) *unstructured.Unstructured {
		return &unstructured.Unstructured{Object: map[string]any{
			"apiVersion": "argoproj.io/v1alpha1", "kind": "ApplicationSet",
			"metadata": map[string]any{"name": "x"},
			"status":   map[string]any{"conditions": conds(map[string]any{"type": "ErrorOccurred", "status": errStatus})},
		}}
	}
	if got := health(appset("False")); got != HealthHealthy {
		t.Errorf("healthy ApplicationSet = %q, want Healthy", got)
	}
	if got := health(appset("True")); got != HealthDegraded {
		t.Errorf("errored ApplicationSet = %q, want Degraded", got)
	}
}
