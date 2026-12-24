package graph

import (
	"slices"
	"testing"

	"k8s.io/apimachinery/pkg/apis/meta/v1/unstructured"
	"k8s.io/apimachinery/pkg/runtime"
)

func TestCuratedRefEdges_CertManager(t *testing.T) {
	cert := &unstructured.Unstructured{Object: map[string]any{
		"apiVersion": "cert-manager.io/v1",
		"kind":       "Certificate",
		"metadata":   map[string]any{"name": "tls", "namespace": "shop", "uid": "cert-uid"},
		"spec": map[string]any{
			"secretName": "tls-cert",
			"issuerRef":  map[string]any{"name": "letsencrypt"}, // kind-less, so only the curated rule links it
		},
	}}
	issuer := &unstructured.Unstructured{Object: map[string]any{
		"apiVersion": "cert-manager.io/v1",
		"kind":       "Issuer",
		"metadata":   map[string]any{"name": "letsencrypt", "namespace": "shop", "uid": "issuer-uid"},
	}}
	secret := &unstructured.Unstructured{Object: map[string]any{
		"apiVersion": "v1",
		"kind":       "Secret",
		"metadata":   map[string]any{"name": "tls-cert", "namespace": "shop", "uid": "sec-uid"},
	}}

	g := Build([]runtime.Object{cert, issuer, secret})
	var got []string
	for _, e := range g.Edges {
		if e.Type != EdgeRefers {
			continue
		}
		if from := nodeByID(g, e.From); from == nil || from.Kind != "Certificate" {
			continue
		}
		if to := nodeByID(g, e.To); to != nil {
			got = append(got, to.Name)
		}
	}
	slices.Sort(got)
	if want := []string{"letsencrypt", "tls-cert"}; !slices.Equal(got, want) {
		t.Errorf("Certificate refers edges resolved to %v, want %v", got, want)
	}
}

// A ClusterIssuer and a local Issuer can have the same name.
func TestCuratedRefEdges_HonorsKind(t *testing.T) {
	obj := func(apiVersion, kind, name string, spec map[string]any) runtime.Object {
		return &unstructured.Unstructured{Object: map[string]any{
			"apiVersion": apiVersion, "kind": kind,
			"metadata": map[string]any{"name": name, "namespace": "shop", "uid": kind + "-" + name},
			"spec":     spec,
		}}
	}
	for _, tc := range []struct{ apiVersion, kind, refField, target, other string }{
		{"cert-manager.io/v1", "Certificate", "issuerRef", "Issuer", "ClusterIssuer"},
		{"external-secrets.io/v1", "ExternalSecret", "secretStoreRef", "SecretStore", "ClusterSecretStore"},
	} {
		for refKind, want := range map[string]bool{"": true, tc.target: true, tc.other: false} {
			ref := map[string]any{"name": "shared"}
			if refKind != "" {
				ref["kind"] = refKind
			}
			g := Build([]runtime.Object{
				obj(tc.apiVersion, tc.kind, "from", map[string]any{tc.refField: ref}),
				obj(tc.apiVersion, tc.target, "shared", nil),
			})
			if got := hasEdge(g, EdgeRefers, tc.kind, "from", tc.target, "shared"); got != want {
				t.Errorf("%s with %s kind %q links the local %s: got %v, want %v", tc.kind, tc.refField, refKind, tc.target, got, want)
			}
		}
	}
}

// The kind is fictional, so that no curated rule applies.
func TestConventionRefEdges_GenericRef(t *testing.T) {
	cr := &unstructured.Unstructured{Object: map[string]any{
		"apiVersion": "example.com/v1",
		"kind":       "Widget",
		"metadata":   map[string]any{"name": "w1", "namespace": "shop", "uid": "widget-uid"},
		"spec": map[string]any{
			"backend": map[string]any{"name": "api", "kind": "Service"},
		},
	}}
	svc := &unstructured.Unstructured{Object: map[string]any{
		"apiVersion": "v1",
		"kind":       "Service",
		"metadata":   map[string]any{"name": "api", "namespace": "shop", "uid": "svc-uid"},
	}}
	g := Build([]runtime.Object{cr, svc})

	var seen bool
	for _, e := range g.Edges {
		if e.Type == EdgeRefers {
			to := nodeByID(g, e.To)
			if to != nil && to.Kind == "Service" && to.Name == "api" {
				seen = true
				break
			}
		}
	}
	if !seen {
		t.Errorf("convention scanner missed Widget.spec.backend → Service/api; edges = %+v", g.Edges)
	}
}

func TestGatewayRouteEdges(t *testing.T) {
	hr := &unstructured.Unstructured{Object: map[string]any{
		"apiVersion": "gateway.networking.k8s.io/v1",
		"kind":       "HTTPRoute",
		"metadata":   map[string]any{"name": "store", "namespace": "shop", "uid": "hr-uid"},
		"spec": map[string]any{
			"rules": []any{
				map[string]any{"backendRefs": []any{
					map[string]any{"name": "api-svc", "port": int64(8080)}, // no kind means Service
					map[string]any{"name": "shared", "kind": "Service", "namespace": "infra"},
					map[string]any{"name": "bucket", "kind": "Bucket"},
				}},
			},
		},
	}}
	apiSvc := &unstructured.Unstructured{Object: map[string]any{
		"apiVersion": "v1", "kind": "Service",
		"metadata": map[string]any{"name": "api-svc", "namespace": "shop", "uid": "api-uid"},
	}}
	shared := &unstructured.Unstructured{Object: map[string]any{
		"apiVersion": "v1", "kind": "Service",
		"metadata": map[string]any{"name": "shared", "namespace": "infra", "uid": "shared-uid"},
	}}
	g := Build([]runtime.Object{hr, apiSvc, shared})

	if !hasEdge(g, EdgeRoutes, "HTTPRoute", "store", "Service", "api-svc") {
		t.Errorf("missing EdgeRoutes HTTPRoute/store -> Service/api-svc (kind-less backendRef); edges = %+v", g.Edges)
	}
	if !hasEdge(g, EdgeRoutes, "HTTPRoute", "store", "Service", "shared") {
		t.Errorf("missing cross-namespace EdgeRoutes to Service/shared; edges = %+v", g.Edges)
	}
	// The convention scanner would repeat the explicit Service backendRef.
	for _, e := range g.Edges {
		if e.Type == EdgeRefers {
			t.Errorf("unexpected EdgeRefers from a Gateway route (generic scanner should be skipped): %+v", e)
		}
	}
}

func TestTraefikIngressRouteEdges(t *testing.T) {
	ir := &unstructured.Unstructured{Object: map[string]any{
		"apiVersion": "traefik.io/v1alpha1",
		"kind":       "IngressRoute",
		"metadata":   map[string]any{"name": "app", "namespace": "shop", "uid": "ir-uid"},
		"spec": map[string]any{
			"routes": []any{
				map[string]any{"match": "Host(`a`)", "services": []any{
					map[string]any{"name": "api-svc", "port": int64(80)},
					map[string]any{"name": "split", "kind": "TraefikService"},
					map[string]any{"name": "web", "namespace": "edge", "port": int64(80)}, // not shop's own "web"
				}},
			},
		},
	}}
	svc := func(name string) runtime.Object {
		return &unstructured.Unstructured{Object: map[string]any{
			"apiVersion": "v1", "kind": "Service",
			"metadata": map[string]any{"name": name, "namespace": "shop", "uid": name + "-uid"},
		}}
	}
	g := Build([]runtime.Object{ir, svc("api-svc"), svc("web")})
	if !hasEdge(g, EdgeRoutes, "IngressRoute", "app", "Service", "api-svc") {
		t.Errorf("missing EdgeRoutes IngressRoute/app -> Service/api-svc; edges = %+v", g.Edges)
	}
	if hasEdge(g, EdgeRoutes, "IngressRoute", "app", "Service", "web") {
		t.Error("a route to edge/web must not link shop/web")
	}
	for _, e := range g.Edges {
		if e.Type == EdgeRefers {
			t.Errorf("unexpected EdgeRefers from a Traefik IngressRoute (generic scanner should be skipped): %+v", e)
		}
	}
}

func TestServiceMonitorScrapesEdges(t *testing.T) {
	sm := &unstructured.Unstructured{Object: map[string]any{
		"apiVersion": "monitoring.coreos.com/v1", "kind": "ServiceMonitor",
		"metadata": map[string]any{"name": "es-mon", "namespace": "shop", "uid": "sm-uid"},
		"spec": map[string]any{
			"selector":          map[string]any{"matchLabels": map[string]any{"app": "es"}},
			"namespaceSelector": map[string]any{"matchNames": []any{"shop"}},
			"endpoints":         []any{map[string]any{"port": "http"}},
		},
	}}
	elsewhere := &unstructured.Unstructured{Object: map[string]any{
		"apiVersion": "operator.victoriametrics.com/v1beta1", "kind": "VMServiceScrape",
		"metadata": map[string]any{"name": "elsewhere", "namespace": "shop", "uid": "vm-uid"},
		"spec": map[string]any{
			"selector":          map[string]any{"matchLabels": map[string]any{"app": "es"}},
			"namespaceSelector": map[string]any{"matchNames": []any{"other-ns"}},
		},
	}}
	everything := &unstructured.Unstructured{Object: map[string]any{
		"apiVersion": "operator.victoriametrics.com/v1beta1", "kind": "VMServiceScrape",
		"metadata": map[string]any{"name": "everything", "namespace": "shop", "uid": "all-uid"},
		"spec":     map[string]any{"endpoints": []any{map[string]any{"port": "http"}}},
	}}
	esSvc := &unstructured.Unstructured{Object: map[string]any{
		"apiVersion": "v1", "kind": "Service",
		"metadata": map[string]any{"name": "es", "namespace": "shop", "uid": "es-uid", "labels": map[string]any{"app": "es"}},
	}}
	webSvc := &unstructured.Unstructured{Object: map[string]any{
		"apiVersion": "v1", "kind": "Service",
		"metadata": map[string]any{"name": "web", "namespace": "shop", "uid": "web-uid", "labels": map[string]any{"app": "web"}},
	}}
	g := Build([]runtime.Object{sm, elsewhere, everything, esSvc, webSvc})

	if !hasEdge(g, EdgeScrapes, "ServiceMonitor", "es-mon", "Service", "es") {
		t.Errorf("a ServiceMonitor should scrape the Service its selector matches; edges = %+v", g.Edges)
	}
	if hasEdge(g, EdgeScrapes, "ServiceMonitor", "es-mon", "Service", "web") {
		t.Error("a ServiceMonitor must NOT scrape a Service its selector doesn't match")
	}
	if hasEdge(g, EdgeScrapes, "VMServiceScrape", "elsewhere", "Service", "es") {
		t.Error("a scrape targeting only other namespaces must not link a local Service")
	}
	for _, svc := range []string{"es", "web"} {
		if !hasEdge(g, EdgeScrapes, "VMServiceScrape", "everything", "Service", svc) {
			t.Errorf("a scrape without a selector must link Service %q; edges = %+v", svc, g.Edges)
		}
	}
}

func TestConventionRefEdges_IgnoresNameValuePair(t *testing.T) {
	cr := &unstructured.Unstructured{Object: map[string]any{
		"apiVersion": "argoproj.io/v1alpha1",
		"kind":       "Workflow",
		"metadata":   map[string]any{"name": "wf", "namespace": "shop", "uid": "wf-uid"},
		"spec": map[string]any{
			"arguments": map[string]any{
				"parameters": []any{
					map[string]any{"name": "message", "value": "hello"},
				},
			},
		},
	}}
	g := Build([]runtime.Object{cr})
	for _, e := range g.Edges {
		if e.Type == EdgeRefers {
			t.Errorf("convention scanner emitted an edge for a name/value parameter: %+v", e)
		}
	}
}

func TestArgoWorkflowTemplateRefs(t *testing.T) {
	tmpl := &unstructured.Unstructured{Object: map[string]any{
		"apiVersion": "argoproj.io/v1alpha1", "kind": "WorkflowTemplate",
		"metadata": map[string]any{"name": "build", "namespace": "ci", "uid": "tmpl-uid"},
	}}
	cron := &unstructured.Unstructured{Object: map[string]any{
		"apiVersion": "argoproj.io/v1alpha1", "kind": "CronWorkflow",
		"metadata": map[string]any{"name": "nightly", "namespace": "ci", "uid": "cron-uid"},
		"spec":     map[string]any{"workflowSpec": map[string]any{"workflowTemplateRef": map[string]any{"name": "build"}}},
	}}
	ctrl := true
	ownedWF := &unstructured.Unstructured{Object: map[string]any{
		"apiVersion": "argoproj.io/v1alpha1", "kind": "Workflow",
		"metadata": map[string]any{"name": "nightly-123", "namespace": "ci", "uid": "owned-uid",
			"ownerReferences": []any{map[string]any{"apiVersion": "argoproj.io/v1alpha1", "kind": "CronWorkflow", "name": "nightly", "uid": "cron-uid", "controller": ctrl}}},
		"spec": map[string]any{"workflowTemplateRef": map[string]any{"name": "build"}},
	}}
	standaloneWF := &unstructured.Unstructured{Object: map[string]any{
		"apiVersion": "argoproj.io/v1alpha1", "kind": "Workflow",
		"metadata": map[string]any{"name": "adhoc", "namespace": "ci", "uid": "adhoc-uid"},
		"spec":     map[string]any{"workflowTemplateRef": map[string]any{"name": "build"}},
	}}

	g := Build([]runtime.Object{tmpl, cron, ownedWF, standaloneWF})
	refersToTmpl := func(fromKind string) bool {
		for _, e := range g.Edges {
			if e.Type != EdgeRefers {
				continue
			}
			if from := nodeByID(g, e.From); from != nil && from.Kind == fromKind {
				if to := nodeByID(g, e.To); to != nil && to.Kind == "WorkflowTemplate" {
					return true
				}
			}
		}
		return false
	}
	if !refersToTmpl("CronWorkflow") {
		t.Error("CronWorkflow should reference its WorkflowTemplate (workflowSpec.workflowTemplateRef)")
	}
	if !refersToTmpl("Workflow") {
		t.Error("a standalone (unowned) Workflow should still reference its WorkflowTemplate")
	}
	for _, e := range g.Edges {
		if e.Type == EdgeRefers && e.From == "owned-uid" {
			t.Error("a controller-owned Workflow must not emit its own WorkflowTemplate edge")
		}
	}
}

func nodeByID(g *Graph, id string) *Node {
	for i := range g.Nodes {
		if g.Nodes[i].ID == id {
			return &g.Nodes[i]
		}
	}
	return nil
}

func TestAsConventionRef(t *testing.T) {
	if _, ok := asConventionRef(map[string]any{}); ok {
		t.Error("a map without a name is not a ref")
	}
	for _, blocker := range []string{"spec", "status", "metadata", "data"} {
		if _, ok := asConventionRef(map[string]any{"name": "x", blocker: map[string]any{}}); ok {
			t.Errorf("a map carrying %q is a body, not a ref", blocker)
		}
	}
	if ref, ok := asConventionRef(map[string]any{"name": "db"}); !ok || ref.name != "db" {
		t.Errorf("bare name = (%+v, %v), want a ref named db", ref, ok)
	}
	if ref, _ := asConventionRef(map[string]any{"name": "db", "kind": "Secret", "apiGroup": "v1", "namespace": "ns"}); ref.kind != "Secret" || ref.namespace != "ns" {
		t.Errorf("full ref = %+v, want kind/namespace populated", ref)
	}
	if _, ok := asConventionRef(map[string]any{"name": "p", "value": "literal"}); ok {
		t.Error("name+value without kind is a parameter, not a ref")
	}
	if ref, ok := asConventionRef(map[string]any{"name": "p", "value": "x", "kind": "Thing"}); !ok || ref.kind != "Thing" {
		t.Errorf("name+value+kind = (%+v, %v), want a ref of kind Thing", ref, ok)
	}
}

func TestConventionRefRequiresUnambiguousGroup(t *testing.T) {
	target := func(group string) *unstructured.Unstructured {
		return &unstructured.Unstructured{Object: map[string]any{"apiVersion": group + ".example/v1", "kind": "Target", "metadata": map[string]any{"name": "shared", "namespace": "shop", "uid": group}}}
	}
	consumer := func(id string, ref map[string]any) *unstructured.Unstructured {
		u := target(id)
		u.SetName(id)
		u.SetKind("Widget")
		u.Object["spec"] = map[string]any{"ref": ref}
		return u
	}
	objs := []runtime.Object{target("first"), target("second"), consumer("consumer", map[string]any{"kind": "Target", "name": "shared", "apiGroup": "first.example"}), consumer("legacy", map[string]any{"kind": "Target", "name": "shared"})}
	g := Build(objs)
	if len(g.Edges) != 1 || g.Edges[0].From != "consumer" || g.Edges[0].To != "first" {
		t.Fatalf("edges = %+v, want consumer -> first only", g.Edges)
	}
}

func TestRefsToAnotherScopeOrGroupDoNotLinkByName(t *testing.T) {
	object := func(apiVersion, kind, name string, spec map[string]any) *unstructured.Unstructured {
		return &unstructured.Unstructured{Object: map[string]any{
			"apiVersion": apiVersion, "kind": kind, "spec": spec,
			"metadata": map[string]any{"name": name, "namespace": "ci", "uid": name + "-" + kind},
		}}
	}
	for name, objs := range map[string][]runtime.Object{
		"cluster-scoped workflow template": {
			object("argoproj.io/v1alpha1", "WorkflowTemplate", "build", nil),
			object("argoproj.io/v1alpha1", "Workflow", "adhoc", map[string]any{
				"workflowTemplateRef": map[string]any{"name": "build", "clusterScope": true}}),
		},
		"group field": {
			object("local.example/v1", "Issuer", "ca", nil),
			object("widgets.example/v1", "Widget", "consumer", map[string]any{
				"issuerRef": map[string]any{"group": "external.example", "kind": "Issuer", "name": "ca"}}),
		},
	} {
		if g := Build(objs); len(g.Edges) != 0 {
			t.Errorf("%s: edges = %+v, want none", name, g.Edges)
		}
	}
}

func TestHPALinksToItsScaleTarget(t *testing.T) {
	object := func(apiVersion, kind string, spec map[string]any) *unstructured.Unstructured {
		return &unstructured.Unstructured{Object: map[string]any{
			"apiVersion": apiVersion, "kind": kind, "spec": spec,
			"metadata": map[string]any{"name": "api", "namespace": "shop", "uid": kind},
		}}
	}
	g := Build([]runtime.Object{
		object("apps/v1", "Deployment", map[string]any{}),
		object("autoscaling/v2", "HorizontalPodAutoscaler", map[string]any{
			"scaleTargetRef": map[string]any{"apiVersion": "apps/v1", "kind": "Deployment", "name": "api"}}),
	})
	if !hasEdge(g, EdgeRefers, "HorizontalPodAutoscaler", "api", "Deployment", "api") {
		t.Errorf("edges = %+v, want HPA -> Deployment", g.Edges)
	}
}
