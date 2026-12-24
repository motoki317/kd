package api_test

import (
	"bufio"
	"context"
	"encoding/json"
	"io"
	"net/http"
	"net/http/httptest"
	"slices"
	"strings"
	"testing"
	"time"

	appsv1 "k8s.io/api/apps/v1"
	corev1 "k8s.io/api/core/v1"
	metav1 "k8s.io/apimachinery/pkg/apis/meta/v1"
	"k8s.io/apimachinery/pkg/runtime"
	"k8s.io/apimachinery/pkg/runtime/schema"
	"k8s.io/apimachinery/pkg/types"
	dynamicfake "k8s.io/client-go/dynamic/fake"
	"k8s.io/client-go/kubernetes/fake"
	"k8s.io/client-go/kubernetes/scheme"
	k8stesting "k8s.io/client-go/testing"

	"github.com/motoki317/kd/internal/api"
	"github.com/motoki317/kd/internal/auth"
	"github.com/motoki317/kd/internal/kube/discovery"
	"github.com/motoki317/kd/internal/kube/graph"
	"github.com/motoki317/kd/internal/kube/registry"
	"github.com/motoki317/kd/internal/kube/store"
	"github.com/motoki317/kd/internal/rbac"
)

// ctxPath is the context segment used in every test URL below — newServer always builds an
// in-cluster registry, which serves a single cache under this sentinel name.
const ctxPath = "/api/v1/contexts/" + registry.InClusterContext

func meta(ns, name, uid string) metav1.ObjectMeta {
	return metav1.ObjectMeta{Namespace: ns, Name: name, UID: types.UID(uid)}
}

// fixtureResources is the closed GVR set the api tests inject through a static discoverer,
// covering every kind referenced by fixtureObjs and the events/logs endpoints.
var fixtureResources = []discovery.Resource{
	{GVR: schema.GroupVersionResource{Group: "", Version: "v1", Resource: "namespaces"}, Kind: "Namespace", Namespaced: false},
	{GVR: schema.GroupVersionResource{Group: "", Version: "v1", Resource: "nodes"}, Kind: "Node", Namespaced: false},
	{GVR: schema.GroupVersionResource{Group: "", Version: "v1", Resource: "pods"}, Kind: "Pod", Namespaced: true},
	{GVR: schema.GroupVersionResource{Group: "", Version: "v1", Resource: "services"}, Kind: "Service", Namespaced: true},
	{GVR: schema.GroupVersionResource{Group: "", Version: "v1", Resource: "configmaps"}, Kind: "ConfigMap", Namespaced: true, ShortNames: []string{"cm"}},
	{GVR: schema.GroupVersionResource{Group: "", Version: "v1", Resource: "secrets"}, Kind: "Secret", Namespaced: true},
	{GVR: schema.GroupVersionResource{Group: "", Version: "v1", Resource: "events"}, Kind: "Event", Namespaced: true},
	{GVR: schema.GroupVersionResource{Group: "apps", Version: "v1", Resource: "deployments"}, Kind: "Deployment", Namespaced: true},
	{GVR: schema.GroupVersionResource{Group: "apps", Version: "v1", Resource: "replicasets"}, Kind: "ReplicaSet", Namespaced: true},
}

// newServer builds an in-cluster registry over a fake typed clientset (for log streaming)
// and a fake dynamic clientset (for cached reads), then prewarms it and wires the API. The
// static discoverer is required because the fake typed clientset's discovery returns nil
// for ServerPreferredResources — we have to inject the GVR set explicitly. policy is a
// policy.yaml document; empty means the built-in default (every user is a viewer).
func newServer(t *testing.T, policy string, objs ...runtime.Object) *httptest.Server {
	t.Helper()
	typed := fake.NewSimpleClientset(objs...)
	dyn := dynamicfake.NewSimpleDynamicClient(scheme.Scheme, objs...)
	// Events are deliberately NOT eager-loaded (DefaultSkipKinds); the events handler queries them
	// live from the API server, so the events-tab test reads them straight from the typed fake — no
	// EagerKinds workaround needed (its absence here is what proves the live-query path works in
	// production, where events are skipped). Discoverer overrides the fake clientset's empty discovery.
	opts := store.Options{
		Discoverer: discovery.Static(fixtureResources),
	}
	reg := registry.NewInCluster(registry.Clients{Typed: typed, Dynamic: dyn}, opts)
	ctx, cancel := context.WithCancel(context.Background())
	t.Cleanup(cancel)
	if err := reg.Prewarm(ctx, registry.InClusterContext); err != nil {
		t.Fatalf("prewarm registry: %v", err)
	}
	p, err := rbac.Parse([]byte(policy))
	if err != nil {
		t.Fatalf("parse policy: %v", err)
	}
	a := api.New(api.FromRegistry(reg), rbac.NewEnforcer(p))
	authCfg := auth.Config{UserHeader: "X-Forwarded-User"}
	srv := httptest.NewServer(authCfg.Middleware(a.Routes()))
	t.Cleanup(srv.Close)
	return srv
}

func get(t *testing.T, srv *httptest.Server, path, user string) (*http.Response, []byte) {
	t.Helper()
	req, _ := http.NewRequest(http.MethodGet, srv.URL+path, nil)
	if user != "" {
		req.Header.Set("X-Forwarded-User", user)
	}
	resp, err := http.DefaultClient.Do(req)
	if err != nil {
		t.Fatalf("GET %s: %v", path, err)
	}
	defer resp.Body.Close()
	body := make([]byte, 0)
	buf := make([]byte, 4096)
	for {
		n, err := resp.Body.Read(buf)
		body = append(body, buf[:n]...)
		if err != nil {
			break
		}
	}
	return resp, body
}

func readSSEEvent[T any](t *testing.T, srv *httptest.Server, path, user, wantEvent string) T {
	t.Helper()
	ctx, cancel := context.WithTimeout(context.Background(), 4*time.Second)
	defer cancel()
	req, _ := http.NewRequestWithContext(ctx, http.MethodGet, srv.URL+path, nil)
	req.Header.Set("X-Forwarded-User", user)
	resp, err := http.DefaultClient.Do(req)
	if err != nil {
		t.Fatalf("stream request: %v", err)
	}
	defer func() { _ = resp.Body.Close() }()

	event := ""
	sc := bufio.NewScanner(resp.Body)
	for sc.Scan() {
		line := sc.Text()
		if strings.HasPrefix(line, "event: ") {
			event = strings.TrimPrefix(line, "event: ")
			continue
		}
		if event != wantEvent || !strings.HasPrefix(line, "data: ") {
			continue
		}
		var out T
		if err := json.Unmarshal([]byte(strings.TrimPrefix(line, "data: ")), &out); err != nil {
			t.Fatalf("unmarshal %s event: %v", wantEvent, err)
		}
		return out
	}
	t.Fatalf("%s event missing", wantEvent)
	var zero T
	return zero
}

var fixtureObjs = []runtime.Object{
	&corev1.Namespace{ObjectMeta: metav1.ObjectMeta{Name: "shop"}},
	&corev1.Namespace{ObjectMeta: metav1.ObjectMeta{Name: "secret-ns"}},
	&appsv1.Deployment{ObjectMeta: meta("shop", "web", "dep-uid"), Spec: appsv1.DeploymentSpec{}},
	&corev1.Pod{ObjectMeta: meta("shop", "web-1", "pod-uid"), Status: corev1.PodStatus{Phase: corev1.PodRunning}},
	&corev1.Secret{
		ObjectMeta: meta("shop", "creds", "sec-uid"),
		Data:       map[string][]byte{"password": []byte("hunter2")},
	},
}

func TestListNamespacesRBAC(t *testing.T) {
	// dev is denied secret-ns; admin sees everything.
	srv := newServer(t, `
roles:
  no-secret-ns:
    deny:
      - namespaces: [secret-ns]
users:
  dev: [no-secret-ns]
  admin: [admin]
`, fixtureObjs...)

	resp, body := get(t, srv, ctxPath+"/namespaces", "dev")
	if resp.StatusCode != http.StatusOK {
		t.Fatalf("status = %d, want 200", resp.StatusCode)
	}
	var out struct {
		Namespaces []struct{ Name string } `json:"namespaces"`
	}
	if err := json.Unmarshal(body, &out); err != nil {
		t.Fatalf("unmarshal: %v\n%s", err, body)
	}
	names := map[string]bool{}
	for _, n := range out.Namespaces {
		names[n.Name] = true
	}
	if !names["shop"] {
		t.Error("dev should see shop")
	}
	if names["secret-ns"] {
		t.Error("dev should not see denied secret-ns")
	}

	_, adminBody := get(t, srv, ctxPath+"/namespaces", "admin")
	if !strings.Contains(string(adminBody), "secret-ns") {
		t.Error("admin should see secret-ns")
	}
}

func TestGetGraph(t *testing.T) {
	srv := newServer(t, "", fixtureObjs...)
	resp, body := get(t, srv, ctxPath+"/namespaces/shop/graph", "alice")
	if resp.StatusCode != http.StatusOK {
		t.Fatalf("status = %d, want 200\n%s", resp.StatusCode, body)
	}
	var g graph.Graph
	if err := json.Unmarshal(body, &g); err != nil {
		t.Fatalf("unmarshal graph: %v\n%s", err, body)
	}
	var kinds []string
	for _, n := range g.Nodes {
		kinds = append(kinds, n.Kind)
	}
	if !contains(kinds, "Deployment") || !contains(kinds, "Pod") {
		t.Errorf("graph kinds = %v, want Deployment and Pod", kinds)
	}
}

// An open tab reconnects right after a restart, while the first LISTs are still running. A partial
// snapshot would replace its graph and drop the selection.
func TestGraphStreamWaitsForInitialSync(t *testing.T) {
	dyn := dynamicfake.NewSimpleDynamicClient(scheme.Scheme, fixtureObjs...)
	dyn.PrependReactor("list", "pods", func(k8stesting.Action) (bool, runtime.Object, error) {
		time.Sleep(300 * time.Millisecond)
		return false, nil, nil
	})
	reg := registry.NewInCluster(registry.Clients{Typed: fake.NewSimpleClientset(), Dynamic: dyn},
		store.Options{Discoverer: discovery.Static(fixtureResources)})
	p, err := rbac.Parse(nil)
	if err != nil {
		t.Fatal(err)
	}
	a := api.New(api.FromRegistry(reg), rbac.NewEnforcer(p))
	srv := httptest.NewServer(auth.Config{UserHeader: "X-Forwarded-User"}.Middleware(a.Routes()))
	defer srv.Close()

	g := readSSEEvent[graph.Graph](t, srv, ctxPath+"/namespaces/shop/graph/stream", "alice", "snapshot")
	if !slices.ContainsFunc(g.Nodes, func(n graph.Node) bool { return n.Kind == "Pod" }) {
		t.Errorf("first snapshot has no Pod: %d nodes", len(g.Nodes))
	}
}

func TestGetGraphForbidden(t *testing.T) {
	srv := newServer(t, `
roles:
  no-secret-ns:
    deny:
      - namespaces: [secret-ns]
users:
  dev: [no-secret-ns]
`, fixtureObjs...)
	resp, _ := get(t, srv, ctxPath+"/namespaces/secret-ns/graph", "dev")
	if resp.StatusCode != http.StatusForbidden {
		t.Errorf("status = %d, want 403", resp.StatusCode)
	}
}

func TestResourceDetailRedactsSecret(t *testing.T) {
	srv := newServer(t, "", fixtureObjs...)
	resp, body := get(t, srv, ctxPath+"/namespaces/shop/resources/Secret/creds", "alice")
	if resp.StatusCode != http.StatusOK {
		t.Fatalf("status = %d, want 200\n%s", resp.StatusCode, body)
	}
	if strings.Contains(string(body), "hunter2") {
		t.Errorf("secret value leaked in detail response:\n%s", body)
	}
	// Encoded form of "hunter2" must not leak either.
	if strings.Contains(string(body), "aHVudGVyMg") {
		t.Errorf("base64 secret value leaked:\n%s", body)
	}
}

func TestUnauthenticatedRejected(t *testing.T) {
	srv := newServer(t, "", fixtureObjs...)
	resp, _ := get(t, srv, ctxPath+"/namespaces", "")
	if resp.StatusCode != http.StatusUnauthorized {
		t.Errorf("status = %d, want 401", resp.StatusCode)
	}
}

// TestResourceEventsHandler exercises the events endpoint through HTTP, including the controller-subtree
// aggregation: a Deployment's events include its pod's event.
func TestResourceEventsHandler(t *testing.T) {
	objs := []runtime.Object{
		&corev1.Namespace{ObjectMeta: metav1.ObjectMeta{Name: "shop"}},
		&appsv1.Deployment{ObjectMeta: meta("shop", "web", "dep-uid")},
		&appsv1.ReplicaSet{ObjectMeta: metav1.ObjectMeta{
			Namespace: "shop", Name: "web-rs", UID: "rs-uid",
			OwnerReferences: []metav1.OwnerReference{{Kind: "Deployment", Name: "web", UID: "dep-uid", Controller: ptr(true)}},
		}, Spec: appsv1.ReplicaSetSpec{Replicas: ptr(int32(1))}, Status: appsv1.ReplicaSetStatus{Replicas: 1}},
		&corev1.Pod{ObjectMeta: metav1.ObjectMeta{
			Namespace: "shop", Name: "web-a", UID: "pa",
			OwnerReferences: []metav1.OwnerReference{{Kind: "ReplicaSet", Name: "web-rs", UID: "rs-uid", Controller: ptr(true)}},
		}, Status: corev1.PodStatus{Phase: corev1.PodRunning}},
		&corev1.Event{
			ObjectMeta:     metav1.ObjectMeta{Namespace: "shop", Name: "evt-1"},
			InvolvedObject: corev1.ObjectReference{Kind: "Pod", Name: "web-a", UID: "pa"},
			Reason:         "FailedScheduling", Type: corev1.EventTypeWarning, Message: "no nodes", Count: 1,
			LastTimestamp: metav1.Now(),
		},
	}
	srv := newServer(t, "", objs...)

	resp, body := get(t, srv, ctxPath+"/namespaces/shop/resources/Deployment/web/events", "alice")
	if resp.StatusCode != http.StatusOK {
		t.Fatalf("status = %d, want 200", resp.StatusCode)
	}
	var got struct {
		Events []struct{ Reason string }
	}
	if err := json.Unmarshal(body, &got); err != nil {
		t.Fatalf("decode: %v", err)
	}
	reasons := make([]string, len(got.Events))
	for i, e := range got.Events {
		reasons[i] = e.Reason
	}
	if !contains(reasons, "FailedScheduling") {
		t.Errorf("Deployment events = %v, want the pod's FailedScheduling (subtree aggregation)", reasons)
	}

	if resp, _ := get(t, srv, ctxPath+"/namespaces/shop/resources/Pod/nope/events", "alice"); resp.StatusCode != http.StatusNotFound {
		t.Errorf("missing resource events status = %d, want 404", resp.StatusCode)
	}
}

// TestEventStreamSendsEvents verifies the SSE events feed sends an initial `events` frame carrying
// the subtree-aggregated list (the Deployment's stream includes its pod's FailedScheduling), so the
// drawer holds one connection instead of polling the REST endpoint.
func TestEventStreamSendsEvents(t *testing.T) {
	objs := []runtime.Object{
		&corev1.Namespace{ObjectMeta: metav1.ObjectMeta{Name: "shop"}},
		&appsv1.Deployment{ObjectMeta: meta("shop", "web", "dep-uid")},
		&appsv1.ReplicaSet{ObjectMeta: metav1.ObjectMeta{
			Namespace: "shop", Name: "web-rs", UID: "rs-uid",
			OwnerReferences: []metav1.OwnerReference{{Kind: "Deployment", Name: "web", UID: "dep-uid", Controller: ptr(true)}},
		}, Spec: appsv1.ReplicaSetSpec{Replicas: ptr(int32(1))}, Status: appsv1.ReplicaSetStatus{Replicas: 1}},
		&corev1.Pod{ObjectMeta: metav1.ObjectMeta{
			Namespace: "shop", Name: "web-a", UID: "pa",
			OwnerReferences: []metav1.OwnerReference{{Kind: "ReplicaSet", Name: "web-rs", UID: "rs-uid", Controller: ptr(true)}},
		}, Status: corev1.PodStatus{Phase: corev1.PodRunning}},
		&corev1.Event{
			ObjectMeta:     metav1.ObjectMeta{Namespace: "shop", Name: "evt-1"},
			InvolvedObject: corev1.ObjectReference{Kind: "Pod", Name: "web-a", UID: "pa"},
			Reason:         "FailedScheduling", Type: corev1.EventTypeWarning, Message: "no nodes", Count: 1,
			LastTimestamp: metav1.Now(),
		},
	}
	srv := newServer(t, "", objs...)
	ctx, cancel := context.WithTimeout(context.Background(), 4*time.Second)
	defer cancel()
	req, _ := http.NewRequestWithContext(ctx, http.MethodGet, srv.URL+ctxPath+"/namespaces/shop/resources/Deployment/web/events/stream", nil)
	req.Header.Set("X-Forwarded-User", "alice")
	resp, err := http.DefaultClient.Do(req)
	if err != nil {
		t.Fatalf("event stream request: %v", err)
	}
	defer resp.Body.Close()
	if ct := resp.Header.Get("Content-Type"); !strings.HasPrefix(ct, "text/event-stream") {
		t.Errorf("content-type = %q, want text/event-stream", ct)
	}
	sc := bufio.NewScanner(resp.Body)
	sawEvents, sawReason := false, false
	for sc.Scan() {
		line := sc.Text()
		if strings.HasPrefix(line, "event: events") {
			sawEvents = true
		}
		if strings.HasPrefix(line, "data: ") && strings.Contains(line, "FailedScheduling") {
			sawReason = true
		}
		if sawEvents && sawReason {
			break
		}
	}
	if !sawEvents {
		t.Error("expected an initial 'events' event on the event stream")
	}
	if !sawReason {
		t.Error("expected the subtree-aggregated FailedScheduling event in the stream payload")
	}
}

// TestNamespacesStreamSendsSnapshot verifies the namespaces SSE feed sends an initial `namespaces`
// frame with the RBAC-filtered list, so the sidebar holds one connection instead of polling /namespaces.
func TestNamespacesStreamSendsSnapshot(t *testing.T) {
	srv := newServer(t, "", fixtureObjs...)
	ctx, cancel := context.WithTimeout(context.Background(), 4*time.Second)
	defer cancel()
	req, _ := http.NewRequestWithContext(ctx, http.MethodGet, srv.URL+ctxPath+"/namespaces/stream", nil)
	req.Header.Set("X-Forwarded-User", "alice")
	resp, err := http.DefaultClient.Do(req)
	if err != nil {
		t.Fatalf("stream request: %v", err)
	}
	defer resp.Body.Close()
	if ct := resp.Header.Get("Content-Type"); !strings.HasPrefix(ct, "text/event-stream") {
		t.Errorf("content-type = %q, want text/event-stream", ct)
	}
	sc := bufio.NewScanner(resp.Body)
	sawEvent, sawShop := false, false
	for sc.Scan() {
		line := sc.Text()
		if strings.HasPrefix(line, "event: namespaces") {
			sawEvent = true
		}
		if strings.HasPrefix(line, "data: ") && strings.Contains(line, "\"shop\"") {
			sawShop = true
		}
		if sawEvent && sawShop {
			break
		}
	}
	if !sawEvent {
		t.Error("expected an initial 'namespaces' event on the namespaces stream")
	}
	if !sawShop {
		t.Error("expected the visible namespace 'shop' in the stream payload")
	}
}

func TestGraphStreamSendsSnapshot(t *testing.T) {
	srv := newServer(t, "", fixtureObjs...)
	ctx, cancel := context.WithTimeout(context.Background(), 4*time.Second)
	defer cancel()
	req, _ := http.NewRequestWithContext(ctx, http.MethodGet, srv.URL+ctxPath+"/namespaces/shop/graph/stream", nil)
	req.Header.Set("X-Forwarded-User", "alice")
	resp, err := http.DefaultClient.Do(req)
	if err != nil {
		t.Fatalf("stream request: %v", err)
	}
	defer resp.Body.Close()
	if ct := resp.Header.Get("Content-Type"); !strings.HasPrefix(ct, "text/event-stream") {
		t.Errorf("content-type = %q, want text/event-stream", ct)
	}
	sc := bufio.NewScanner(resp.Body)
	sawSnapshot, sawSummary := false, false
	for sc.Scan() {
		if strings.HasPrefix(sc.Text(), "event: snapshot") {
			sawSnapshot = true
		}
		// The summary event lets the sidebar override the streamed /namespaces health from the
		// UNFILTERED graph — so the sidebar can't disagree with /namespaces just because the
		// current view filtered out a degraded resource.
		if strings.HasPrefix(sc.Text(), "event: summary") {
			sawSummary = true
		}
		if sawSnapshot && sawSummary {
			break
		}
	}
	if !sawSnapshot {
		t.Error("expected an initial 'snapshot' event on the graph stream")
	}
	if !sawSummary {
		t.Error("expected a 'summary' event on the graph stream")
	}
}

func TestClusterScopeGraphStreamMarksLoggableNodePerViewer(t *testing.T) {
	objs := []runtime.Object{
		&corev1.Namespace{ObjectMeta: metav1.ObjectMeta{Name: "team-a"}},
		&corev1.Node{ObjectMeta: metav1.ObjectMeta{Name: "node-a", UID: "node-a-uid"}},
		&corev1.Pod{
			ObjectMeta: metav1.ObjectMeta{
				Namespace: "team-a", Name: "agent-a", UID: "agent-a-uid",
				OwnerReferences: []metav1.OwnerReference{{
					APIVersion: "v1", Kind: "Node", Name: "node-a", UID: "node-a-uid", Controller: ptr(true),
				}},
			},
			Status: corev1.PodStatus{Phase: corev1.PodRunning},
		},
	}
	srv := newServer(t, `
roles:
  no-team-a-logs:
    deny:
      - namespaces: [team-a]
        resources: [logs]
        actions: [get]
users:
  dev: [no-team-a-logs]
`, objs...)

	readNode := func(user string) graph.Node {
		t.Helper()
		g := readSSEEvent[graph.Graph](t, srv,
			ctxPath+"/namespaces/"+api.ClusterScopeNamespace+"/graph/stream", user, "snapshot")
		for _, n := range g.Nodes {
			if n.Kind == "Node" && n.Name == "node-a" {
				return n
			}
		}
		t.Fatal("node-a missing from cluster snapshot")
		return graph.Node{}
	}

	if n := readNode("alice"); !n.Loggable {
		t.Errorf("allowed viewer node = %+v, want loggable", n)
	}
	if n := readNode("dev"); n.Loggable {
		t.Errorf("logs-denied viewer node = %+v, want unmarked", n)
	}
}

func TestNamespaceGraphStreamMarksLoggableOwnerPerViewer(t *testing.T) {
	owner := &corev1.ConfigMap{ObjectMeta: metav1.ObjectMeta{Namespace: "team-a", Name: "build-a", UID: "build-a-uid"}}
	objs := []runtime.Object{
		&corev1.Namespace{ObjectMeta: metav1.ObjectMeta{Name: "team-a"}},
		owner,
		&corev1.Pod{
			ObjectMeta: metav1.ObjectMeta{
				Namespace: "team-a", Name: "finished-a", UID: "finished-a-uid",
				OwnerReferences: []metav1.OwnerReference{{
					APIVersion: "v1", Kind: "ConfigMap", Name: owner.Name, UID: owner.UID, Controller: ptr(true),
				}},
			},
			Status: corev1.PodStatus{Phase: corev1.PodSucceeded},
		},
	}
	srv := newServer(t, `
roles:
  no-team-a-logs:
    deny:
      - namespaces: [team-a]
        resources: [logs]
        actions: [get]
users:
  dev: [no-team-a-logs]
`, objs...)

	readOwner := func(user string) graph.Node {
		t.Helper()
		g := readSSEEvent[graph.Graph](t, srv,
			ctxPath+"/namespaces/team-a/graph/stream", user, "snapshot")
		for _, n := range g.Nodes {
			if n.Kind == "ConfigMap" && n.Name == owner.Name {
				return n
			}
		}
		t.Fatalf("%s missing from namespace snapshot", owner.Name)
		return graph.Node{}
	}

	if n := readOwner("alice"); !n.Loggable {
		t.Errorf("allowed viewer owner = %+v, want loggable", n)
	}
	if n := readOwner("dev"); n.Loggable {
		t.Errorf("logs-denied viewer owner = %+v, want unmarked", n)
	}
}

func TestGraphStreamCapacityKeepsTerminalPodAsLogSource(t *testing.T) {
	objs := []runtime.Object{
		&corev1.Namespace{ObjectMeta: metav1.ObjectMeta{Name: "team-a"}},
		&corev1.Node{ObjectMeta: metav1.ObjectMeta{Name: "node-a", UID: "node-a-uid"}},
		&corev1.Node{ObjectMeta: metav1.ObjectMeta{Name: "node-b", UID: "node-b-uid"}},
		&corev1.Pod{
			ObjectMeta: metav1.ObjectMeta{
				Namespace: "team-a", Name: "finished-a", UID: "finished-a-uid",
				OwnerReferences: []metav1.OwnerReference{{
					APIVersion: "v1", Kind: "Node", Name: "node-a", UID: "node-a-uid", Controller: ptr(true),
				}},
			},
			Status: corev1.PodStatus{Phase: corev1.PodSucceeded},
		},
	}
	srv := newServer(t, `
roles:
  no-team-a-logs:
    deny:
      - namespaces: [team-a]
        resources: [logs]
        actions: [get]
users:
  dev: [no-team-a-logs]
`, objs...)

	type capacityNodes struct {
		Nodes []graph.Node `json:"nodes"`
	}
	readCapacity := func(user string) map[string]graph.Node {
		t.Helper()
		payload := readSSEEvent[capacityNodes](t, srv,
			ctxPath+"/namespaces/team-a/graph/stream", user, "capacity")
		seen := map[string]graph.Node{}
		for _, n := range payload.Nodes {
			seen[n.Name] = n
			if n.Kind == "Pod" {
				t.Errorf("terminal pod must be absent from capacity nodes, got %+v", n)
			}
		}
		return seen
	}

	allowed := readCapacity("alice")
	if n, ok := allowed["node-a"]; !ok || !n.Loggable {
		t.Errorf("terminal-pod owner = %+v, want loggable", n)
	}
	if n, ok := allowed["node-b"]; !ok || n.Loggable {
		t.Errorf("node without a source pod = %+v, want unmarked", n)
	}
	if n := readCapacity("dev")["node-a"]; n.Loggable {
		t.Errorf("logs-denied terminal-pod owner = %+v, want unmarked", n)
	}
}

func TestLogStream(t *testing.T) {
	srv := newServer(t, "", fixtureObjs...)
	ctx, cancel := context.WithTimeout(context.Background(), 4*time.Second)
	defer cancel()
	url := srv.URL + ctxPath + "/namespaces/shop/resources/Pod/web-1/log/stream?follow=false"
	req, _ := http.NewRequestWithContext(ctx, http.MethodGet, url, nil)
	req.Header.Set("X-Forwarded-User", "alice")
	resp, err := http.DefaultClient.Do(req)
	if err != nil {
		t.Fatalf("log stream request: %v", err)
	}
	defer resp.Body.Close()
	if resp.StatusCode != http.StatusOK {
		t.Fatalf("status = %d, want 200", resp.StatusCode)
	}
	sc := bufio.NewScanner(resp.Body)
	sawLog := false
	for sc.Scan() {
		if strings.HasPrefix(sc.Text(), "event: log") {
			sawLog = true
			break
		}
	}
	if !sawLog {
		t.Error("expected a 'log' event on the pod log stream")
	}
}

// TestClusterScopedLogStream verifies a cluster-scoped resource's logs resolve through the cluster
// sentinel: a control-plane Node owns its static pods (mirror-pod ownerReferences), and those pods
// are namespaced — absent from the cluster-scope snapshot — so the handler must merge cluster-wide
// pods in or the Node's Logs tab waits on "no pods" forever.
func TestClusterScopedLogStream(t *testing.T) {
	objs := []runtime.Object{
		&corev1.Namespace{ObjectMeta: metav1.ObjectMeta{Name: "kube-system"}},
		&corev1.Node{ObjectMeta: metav1.ObjectMeta{Name: "cp-1", UID: "node-uid"}},
		&corev1.Pod{ObjectMeta: metav1.ObjectMeta{
			Namespace: "kube-system", Name: "etcd-cp-1", UID: "etcd-uid",
			OwnerReferences: []metav1.OwnerReference{{Kind: "Node", Name: "cp-1", UID: "node-uid", Controller: ptr(true)}},
		}, Status: corev1.PodStatus{Phase: corev1.PodRunning}},
	}
	srv := newServer(t, "", objs...)
	ctx, cancel := context.WithTimeout(context.Background(), 4*time.Second)
	defer cancel()
	url := srv.URL + ctxPath + "/namespaces/" + api.ClusterScopeNamespace + "/resources/Node/cp-1/log/stream?follow=false"
	req, _ := http.NewRequestWithContext(ctx, http.MethodGet, url, nil)
	req.Header.Set("X-Forwarded-User", "alice")
	resp, err := http.DefaultClient.Do(req)
	if err != nil {
		t.Fatalf("log stream request: %v", err)
	}
	defer resp.Body.Close()
	if resp.StatusCode != http.StatusOK {
		t.Fatalf("status = %d, want 200", resp.StatusCode)
	}
	sc := bufio.NewScanner(resp.Body)
	sawLog := false
	for sc.Scan() {
		if strings.HasPrefix(sc.Text(), "event: log") {
			sawLog = true
			break
		}
	}
	if !sawLog {
		t.Error("expected a 'log' event for the Node's static pod via the cluster scope")
	}
}

// TestAggregatedLogStream verifies a workload's log stream merges its descendant pods, tagging
// each line with the source pod so the client can label them.
func TestAggregatedLogStream(t *testing.T) {
	owner := func(uid string) []metav1.OwnerReference {
		return []metav1.OwnerReference{{Kind: "ReplicaSet", Name: "web-rs", UID: types.UID(uid), Controller: ptr(true)}}
	}
	objs := []runtime.Object{
		&corev1.Namespace{ObjectMeta: metav1.ObjectMeta{Name: "shop"}},
		&appsv1.Deployment{ObjectMeta: meta("shop", "web", "dep-uid")},
		&appsv1.ReplicaSet{ObjectMeta: metav1.ObjectMeta{
			Namespace: "shop", Name: "web-rs", UID: "rs-uid",
			OwnerReferences: []metav1.OwnerReference{{Kind: "Deployment", Name: "web", UID: "dep-uid", Controller: ptr(true)}},
		}, Spec: appsv1.ReplicaSetSpec{Replicas: ptr(int32(2))}, Status: appsv1.ReplicaSetStatus{Replicas: 2}},
		&corev1.Pod{ObjectMeta: metav1.ObjectMeta{Namespace: "shop", Name: "web-a", UID: "pa", OwnerReferences: owner("rs-uid")}, Status: corev1.PodStatus{Phase: corev1.PodRunning}},
		&corev1.Pod{ObjectMeta: metav1.ObjectMeta{Namespace: "shop", Name: "web-b", UID: "pb", OwnerReferences: owner("rs-uid")}, Status: corev1.PodStatus{Phase: corev1.PodRunning}},
	}
	srv := newServer(t, "", objs...)
	ctx, cancel := context.WithTimeout(context.Background(), 4*time.Second)
	defer cancel()
	url := srv.URL + ctxPath + "/namespaces/shop/resources/Deployment/web/log/stream?follow=false"
	req, _ := http.NewRequestWithContext(ctx, http.MethodGet, url, nil)
	req.Header.Set("X-Forwarded-User", "alice")
	resp, err := http.DefaultClient.Do(req)
	if err != nil {
		t.Fatalf("log stream request: %v", err)
	}
	defer resp.Body.Close()
	if resp.StatusCode != http.StatusOK {
		t.Fatalf("status = %d, want 200", resp.StatusCode)
	}

	seenPods := map[string]bool{}
	sc := bufio.NewScanner(resp.Body)
	for sc.Scan() {
		line := sc.Text()
		if !strings.HasPrefix(line, "data: ") {
			continue
		}
		var ll struct{ Pod string }
		if json.Unmarshal([]byte(strings.TrimPrefix(line, "data: ")), &ll) == nil && ll.Pod != "" {
			seenPods[ll.Pod] = true
		}
	}
	// The fake clientset returns a canned log line per GetLogs call, so each descendant pod
	// contributes at least one tagged line.
	if !seenPods["web-a"] || !seenPods["web-b"] {
		t.Errorf("aggregated stream covered pods %v, want both web-a and web-b", seenPods)
	}
}

// The client needs a source container tag to label and timestamp-order the merged view across init,
// app, and ephemeral containers.
func TestAllContainersLogStream(t *testing.T) {
	objs := []runtime.Object{
		&corev1.Namespace{ObjectMeta: metav1.ObjectMeta{Name: "shop"}},
		&corev1.Pod{
			ObjectMeta: metav1.ObjectMeta{Namespace: "shop", Name: "web-1", UID: "p1"},
			Spec: corev1.PodSpec{
				InitContainers: []corev1.Container{{Name: "setup"}},
				Containers:     []corev1.Container{{Name: "app"}, {Name: "sidecar"}},
				EphemeralContainers: []corev1.EphemeralContainer{{
					EphemeralContainerCommon: corev1.EphemeralContainerCommon{Name: "debugger"},
				}},
			},
			Status: corev1.PodStatus{Phase: corev1.PodRunning},
		},
	}
	srv := newServer(t, "", objs...)
	ctx, cancel := context.WithTimeout(context.Background(), 4*time.Second)
	defer cancel()
	url := srv.URL + ctxPath + "/namespaces/shop/resources/Pod/web-1/log/stream?follow=false&container=__all__"
	req, _ := http.NewRequestWithContext(ctx, http.MethodGet, url, nil)
	req.Header.Set("X-Forwarded-User", "alice")
	resp, err := http.DefaultClient.Do(req)
	if err != nil {
		t.Fatalf("log stream request: %v", err)
	}
	defer resp.Body.Close()
	if resp.StatusCode != http.StatusOK {
		t.Fatalf("status = %d, want 200", resp.StatusCode)
	}
	seen := map[string]bool{}
	sc := bufio.NewScanner(resp.Body)
	for sc.Scan() {
		line := sc.Text()
		if !strings.HasPrefix(line, "data: ") {
			continue
		}
		var ll struct{ Container string }
		if json.Unmarshal([]byte(strings.TrimPrefix(line, "data: ")), &ll) == nil && ll.Container != "" {
			seen[ll.Container] = true
		}
		if seen["setup"] && seen["app"] && seen["sidecar"] && seen["debugger"] {
			break
		}
	}
	if !seen["setup"] || !seen["app"] || !seen["sidecar"] || !seen["debugger"] {
		t.Errorf("all-containers stream tagged containers %v, want setup, app, sidecar, and debugger", seen)
	}
}

func ptr[T any](v T) *T { return &v }

// denyShopLogsYAML denies the `logs` resource in the shop namespace to user dev, on top of
// the viewer default — the namespace-scoped log-deny shape both log tests below need.
const denyShopLogsYAML = `
roles:
  no-shop-logs:
    deny:
      - namespaces: [shop]
        resources: [logs]
users:
  dev: [no-shop-logs]
`

func TestLogStreamForbidden(t *testing.T) {
	srv := newServer(t, denyShopLogsYAML, fixtureObjs...)
	resp, _ := get(t, srv, ctxPath+"/namespaces/shop/resources/Pod/web-1/log/stream", "dev")
	if resp.StatusCode != http.StatusForbidden {
		t.Errorf("status = %d, want 403", resp.StatusCode)
	}
}

// TestClusterScopeLogStreamRespectsNamespaceDeny guards the cluster-scope log path against an RBAC
// bypass: the path merges pods from every namespace (a Node's static pods ride along), but the
// request is authorized only against the cluster scope. A pod whose namespace the caller is denied
// `logs` on must NOT stream just because it was addressed through `__cluster__`. dev is allowed the
// cluster scope (viewer default) but denied shop logs, so the cluster-scope request returns 200
// (cluster logs are permitted) yet yields NO log event for the shop pod web-1.
func TestClusterScopeLogStreamRespectsNamespaceDeny(t *testing.T) {
	srv := newServer(t, denyShopLogsYAML, fixtureObjs...)
	ctx, cancel := context.WithTimeout(context.Background(), 3*time.Second)
	defer cancel()
	url := srv.URL + ctxPath + "/namespaces/" + api.ClusterScopeNamespace + "/resources/Pod/web-1/log/stream?follow=false"
	req, _ := http.NewRequestWithContext(ctx, http.MethodGet, url, nil)
	req.Header.Set("X-Forwarded-User", "dev")
	resp, err := http.DefaultClient.Do(req)
	if err != nil {
		t.Fatalf("log stream request: %v", err)
	}
	defer resp.Body.Close()
	if resp.StatusCode != http.StatusOK {
		t.Fatalf("status = %d, want 200 (cluster-scope logs are allowed)", resp.StatusCode)
	}
	sc := bufio.NewScanner(resp.Body)
	for sc.Scan() {
		if strings.HasPrefix(sc.Text(), "event: log") {
			t.Fatal("streamed a shop pod's logs via the cluster scope despite a shop logs deny — RBAC bypass")
		}
		if strings.HasPrefix(sc.Text(), "event: done") {
			break // one-shot dump finished with no pods, as expected
		}
	}
}

// TestContextsHandlerInClusterMode covers the gating contract used by the client switcher:
// in-cluster mode reports enabled=false and a single ready context, so the UI knows to hide
// the switcher (FR-001 / FR-005).
func TestContextsHandlerInClusterMode(t *testing.T) {
	srv := newServer(t, "", fixtureObjs...)
	resp, body := get(t, srv, "/api/v1/contexts", "alice")
	if resp.StatusCode != http.StatusOK {
		t.Fatalf("status = %d, want 200\n%s", resp.StatusCode, body)
	}
	var out struct {
		Enabled  bool   `json:"enabled"`
		Default  string `json:"default"`
		Contexts []struct {
			Name   string `json:"name"`
			Status string `json:"status"`
		} `json:"contexts"`
		Build struct {
			Version string `json:"version"`
			Commit  string `json:"commit"`
		} `json:"build"`
	}
	if err := json.Unmarshal(body, &out); err != nil {
		t.Fatalf("unmarshal: %v\n%s", err, body)
	}
	if out.Enabled {
		t.Error("enabled = true, want false in in-cluster mode")
	}
	if out.Default != registry.InClusterContext {
		t.Errorf("default = %q, want %q", out.Default, registry.InClusterContext)
	}
	if len(out.Contexts) != 1 || out.Contexts[0].Name != registry.InClusterContext || out.Contexts[0].Status != "ready" {
		t.Errorf("contexts = %+v, want one ready %q entry", out.Contexts, registry.InClusterContext)
	}
	// Build identity rides the bootstrap response (the About card reads it). The test binary has no
	// ldflags stamp, so version.Get falls back to dev/unknown or the VCS stamp — never empty.
	if out.Build.Version == "" || out.Build.Commit == "" {
		t.Errorf("build = %+v, want non-empty version and commit", out.Build)
	}
}

// TestKindsHandler covers the /kinds discovery endpoint the client uses to label cards with the
// cluster's own abbreviations: kinds the API gives a short name appear, kinds without are absent.
func TestKindsHandler(t *testing.T) {
	srv := newServer(t, "", fixtureObjs...)
	resp, body := get(t, srv, ctxPath+"/kinds", "alice")
	if resp.StatusCode != http.StatusOK {
		t.Fatalf("status = %d, want 200\n%s", resp.StatusCode, body)
	}
	var out struct {
		ShortNames map[string]string `json:"shortNames"`
	}
	if err := json.Unmarshal(body, &out); err != nil {
		t.Fatalf("unmarshal: %v\n%s", err, body)
	}
	if out.ShortNames["ConfigMap"] != "cm" {
		t.Errorf("ConfigMap short = %q, want %q", out.ShortNames["ConfigMap"], "cm")
	}
	if _, ok := out.ShortNames["Secret"]; ok {
		t.Errorf("Secret should be absent (no API short name), got %q", out.ShortNames["Secret"])
	}
}

// TestUnknownContext404 ensures path-level ctx mismatches surface as 404 rather than 500,
// so a stale ?ctx= bookmark doesn't crash the client.
// TestNamespacesIncludesClusterPseudoEntry covers FR-004: the [cluster] pseudo-namespace
// is listed alongside real namespaces (pinned first by handleNamespaces) so the client can
// surface it in the sidebar without the operator having to know the sentinel name.
func TestNamespacesIncludesClusterPseudoEntry(t *testing.T) {
	srv := newServer(t, "", fixtureObjs...)
	resp, body := get(t, srv, ctxPath+"/namespaces", "alice")
	if resp.StatusCode != http.StatusOK {
		t.Fatalf("status = %d, want 200\n%s", resp.StatusCode, body)
	}
	var out struct {
		Namespaces []struct{ Name string } `json:"namespaces"`
	}
	if err := json.Unmarshal(body, &out); err != nil {
		t.Fatalf("unmarshal: %v\n%s", err, body)
	}
	if len(out.Namespaces) == 0 || out.Namespaces[0].Name != api.ClusterScopeNamespace {
		t.Errorf("namespaces[0] = %+v, want pinned %q first", out.Namespaces, api.ClusterScopeNamespace)
	}
}

// TestNamespacesHidesClusterPseudoEntryWhenDenied covers the RBAC gate on the cluster
// pseudo-namespace: a user with only namespaced grants (no cluster-scoped read like nodes)
// gets the namespace list without a [cluster] entry, so the sidebar doesn't surface a row
// that 403s on every drill-in. The policy locks down the defaults and grants alice every
// action in `shop` only.
func TestNamespacesHidesClusterPseudoEntryWhenDenied(t *testing.T) {
	srv := newServer(t, `
defaultRoles: []
roles:
  shop-only:
    allow:
      - namespaces: [shop]
users:
  alice: [shop-only]
`, fixtureObjs...)
	resp, body := get(t, srv, ctxPath+"/namespaces", "alice")
	if resp.StatusCode != http.StatusOK {
		t.Fatalf("status = %d, want 200\n%s", resp.StatusCode, body)
	}
	var out struct {
		Namespaces []struct{ Name string } `json:"namespaces"`
	}
	if err := json.Unmarshal(body, &out); err != nil {
		t.Fatalf("unmarshal: %v\n%s", err, body)
	}
	for _, ns := range out.Namespaces {
		if ns.Name == api.ClusterScopeNamespace {
			t.Errorf("namespaces should NOT include %q for a user without cluster-scope read", api.ClusterScopeNamespace)
		}
	}
}

// TestNamespacesShowsClusterEntryForClusterScopedGrant is the positive half of the gate:
// a `clusterScoped: true` allow rule must surface the [cluster] sidebar entry, and the
// entry must agree with the drill-in (the cluster graph request succeeds for the same user).
func TestNamespacesShowsClusterEntryForClusterScopedGrant(t *testing.T) {
	srv := newServer(t, `
defaultRoles: []
roles:
  cluster-viewer:
    allow:
      - clusterScoped: true
users:
  carol: [cluster-viewer]
`, fixtureObjs...)
	resp, body := get(t, srv, ctxPath+"/namespaces", "carol")
	if resp.StatusCode != http.StatusOK {
		t.Fatalf("status = %d, want 200\n%s", resp.StatusCode, body)
	}
	var out struct {
		Namespaces []struct{ Name string } `json:"namespaces"`
	}
	if err := json.Unmarshal(body, &out); err != nil {
		t.Fatalf("unmarshal: %v\n%s", err, body)
	}
	if len(out.Namespaces) != 1 || out.Namespaces[0].Name != api.ClusterScopeNamespace {
		t.Errorf("namespaces = %v, want exactly the %q entry", out.Namespaces, api.ClusterScopeNamespace)
	}
	if resp, _ := get(t, srv, ctxPath+"/namespaces/"+api.ClusterScopeNamespace+"/graph", "carol"); resp.StatusCode != http.StatusOK {
		t.Errorf("cluster graph status = %d, want 200 (sidebar entry must not 403 on drill-in)", resp.StatusCode)
	}
}

// TestClusterScopeGraph covers the routing contract: GET /namespaces/__cluster__/graph
// serves the cluster snapshot (cluster-scoped objects, no namespaced ones) via the same
// handler path as a real namespace.
func TestClusterScopeGraph(t *testing.T) {
	objs := []runtime.Object{
		&corev1.Namespace{ObjectMeta: metav1.ObjectMeta{Name: "shop"}},
		&corev1.Node{ObjectMeta: metav1.ObjectMeta{Name: "node-1", UID: "n1"}},
		&corev1.Pod{ObjectMeta: meta("shop", "web-1", "p1"), Status: corev1.PodStatus{Phase: corev1.PodRunning}},
	}
	srv := newServer(t, "", objs...)
	resp, body := get(t, srv, ctxPath+"/namespaces/"+api.ClusterScopeNamespace+"/graph?view=all", "alice")
	if resp.StatusCode != http.StatusOK {
		t.Fatalf("status = %d, want 200\n%s", resp.StatusCode, body)
	}
	var g graph.Graph
	if err := json.Unmarshal(body, &g); err != nil {
		t.Fatalf("unmarshal: %v\n%s", err, body)
	}
	var hasNode, hasPod bool
	for _, n := range g.Nodes {
		switch n.Kind {
		case "Node":
			hasNode = true
		case "Pod":
			hasPod = true
		}
	}
	if !hasNode {
		t.Error("cluster snapshot should include the Node")
	}
	if hasPod {
		t.Error("cluster snapshot should NOT include namespaced Pods")
	}
}

func TestUnknownContext404(t *testing.T) {
	srv := newServer(t, "", fixtureObjs...)
	resp, _ := get(t, srv, "/api/v1/contexts/missing/namespaces", "alice")
	if resp.StatusCode != http.StatusNotFound {
		t.Errorf("status = %d, want 404", resp.StatusCode)
	}
}

func contains(s []string, v string) bool {
	for _, x := range s {
		if x == v {
			return true
		}
	}
	return false
}

// Shutdown waits for open requests, so a stream that outlives CloseStreams would hold it.
func TestCloseStreamsEndsOnlyStreams(t *testing.T) {
	reg := registry.NewInCluster(registry.Clients{Typed: fake.NewSimpleClientset(), Dynamic: dynamicfake.NewSimpleDynamicClient(scheme.Scheme)},
		store.Options{Discoverer: discovery.Static(fixtureResources)})
	if err := reg.Prewarm(t.Context(), registry.InClusterContext); err != nil {
		t.Fatal(err)
	}
	p, err := rbac.Parse(nil)
	if err != nil {
		t.Fatal(err)
	}
	a := api.New(api.FromRegistry(reg), rbac.NewEnforcer(p))
	srv := httptest.NewServer(auth.Config{UserHeader: "X-Forwarded-User"}.Middleware(a.Routes()))
	defer srv.Close()

	ctx, cancel := context.WithTimeout(t.Context(), 4*time.Second)
	defer cancel()
	req, _ := http.NewRequestWithContext(ctx, http.MethodGet, srv.URL+ctxPath+"/namespaces/shop/graph/stream", nil)
	req.Header.Set("X-Forwarded-User", "alice")
	resp, err := http.DefaultClient.Do(req)
	if err != nil {
		t.Fatal(err)
	}
	defer resp.Body.Close()
	a.CloseStreams()
	if _, err := io.Copy(io.Discard, resp.Body); err != nil {
		t.Errorf("the stream stayed open: %v", err)
	}
	if resp, _ := get(t, srv, ctxPath+"/namespaces/shop/graph", "alice"); resp.StatusCode != http.StatusOK {
		t.Errorf("plain request = %d, want 200", resp.StatusCode)
	}
}

func TestDashboardScopesCapacityAndNamespaceObjects(t *testing.T) {
	objs := append([]runtime.Object{}, fixtureObjs...)
	objs = append(objs, &corev1.Pod{ObjectMeta: meta("secret-ns", "hidden-pod", "hidden-uid"), Status: corev1.PodStatus{Phase: corev1.PodRunning}}, &corev1.Node{ObjectMeta: meta("", "host-a", "host-uid")})
	srv := newServer(t, `deny:
  - namespaces: [secret-ns]
  - clusterScoped: true
    resources: [nodes]
`, objs...)
	g := readSSEEvent[graph.Graph](t, srv, ctxPath+"/namespaces/shop/graph/stream", "alice", "capacity")
	if len(g.Nodes) != 1 || g.Nodes[0].ID != "pod-uid" {
		t.Errorf("capacity nodes = %+v, want only permitted pod", g.Nodes)
	}
	for _, path := range []string{"/graph", "/resources/Namespace/secret-ns"} {
		_, body := get(t, srv, ctxPath+"/namespaces/"+api.ClusterScopeNamespace+path, "alice")
		if strings.Contains(string(body), "secret-ns") {
			t.Errorf("%s exposed a denied namespace", path)
		}
	}
}

func TestClusterResourceEventsExcludeDeniedNamespaces(t *testing.T) {
	objs := []runtime.Object{&corev1.Node{ObjectMeta: meta("", "host-a", "host-uid")}}
	for _, ns := range []string{"team-a", "team-b"} {
		objs = append(objs, &corev1.Event{ObjectMeta: meta(ns, "host-event", ns), InvolvedObject: corev1.ObjectReference{UID: "host-uid", Kind: "Node", Name: "host-a"}, Reason: ns})
	}
	srv := newServer(t, `deny: [{namespaces: [team-b]}]`, objs...)
	path := ctxPath + "/namespaces/" + api.ClusterScopeNamespace + "/resources/Node/host-a/events"
	resp, body := get(t, srv, path, "alice")
	if resp.StatusCode != 200 || !strings.Contains(string(body), "team-a") || strings.Contains(string(body), "team-b") {
		t.Fatalf("events: %d %s", resp.StatusCode, body)
	}
}

// Kubelets do not know the API server's UIDs for their own Node and static pods, so their events
// carry the node name or the static pod's local UID instead.
func TestResourceEventsMatchesKubeletUIDs(t *testing.T) {
	mirror := meta("team-a", "proxy-host-a", "mirror-uid")
	mirror.Annotations = map[string]string{corev1.MirrorPodAnnotationKey: "static-uid"}
	event := func(name string, about corev1.ObjectReference) *corev1.Event {
		return &corev1.Event{ObjectMeta: meta("team-a", name, name), InvolvedObject: about, Reason: name}
	}
	srv := newServer(t, "",
		&corev1.Namespace{ObjectMeta: metav1.ObjectMeta{Name: "team-a"}},
		&corev1.Node{ObjectMeta: meta("", "host-a", "host-uid")},
		&corev1.Pod{ObjectMeta: mirror},
		event("NodeHasDiskPressure", corev1.ObjectReference{Kind: "Node", Name: "host-a", UID: "host-a"}),
		event("OtherNodeReady", corev1.ObjectReference{Kind: "Node", Name: "host-b", UID: "host-b"}),
		event("BackOff", corev1.ObjectReference{APIVersion: "v1", Kind: "Pod", Name: "proxy-host-a", UID: "static-uid"}),
	)
	for _, tc := range []struct{ path, want string }{
		{"/namespaces/" + api.ClusterScopeNamespace + "/resources/Node/host-a/events", "NodeHasDiskPressure"},
		{"/namespaces/team-a/resources/Pod/proxy-host-a/events", "BackOff"},
	} {
		_, body := get(t, srv, ctxPath+tc.path, "alice")
		var got struct{ Events []struct{ Reason string } }
		if err := json.Unmarshal(body, &got); err != nil {
			t.Fatalf("decode %s: %v", body, err)
		}
		if len(got.Events) != 1 || got.Events[0].Reason != tc.want {
			t.Errorf("%s: events = %+v, want only %s", tc.path, got.Events, tc.want)
		}
	}
}
