package api_test

import (
	"context"
	"encoding/json"
	"net/http"
	"net/http/httptest"
	"slices"
	"strings"
	"testing"
	"time"

	"github.com/coder/websocket"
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

const ctxPath = "/api/v1/contexts/" + registry.InClusterContext

func meta(ns, name, uid string) metav1.ObjectMeta {
	return metav1.ObjectMeta{Namespace: ns, Name: name, UID: types.UID(uid)}
}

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

// newServer injects a static discoverer because the fake clientset discovers nothing. An empty policy
// means the built-in default.
func newServer(t *testing.T, policy string, objs ...runtime.Object) *httptest.Server {
	t.Helper()
	typed := fake.NewSimpleClientset(objs...)
	dyn := dynamicfake.NewSimpleDynamicClient(scheme.Scheme, objs...)
	// Keep events out of the cache here: production skips them too, and the events tests prove the live read.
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

func readEvent[T any](t *testing.T, srv *httptest.Server, path, user, event string) T {
	t.Helper()
	return api.NextEvent[T](api.DialStream(t, srv, path, user), event)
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

// An open tab reconnects during startup; a partial snapshot would replace its graph and drop the selection.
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

	g := readEvent[graph.Graph](t, srv, ctxPath+"/namespaces/shop/graph/stream", "alice", "snapshot")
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
	// "hunter2" in base64.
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
	got := readEvent[struct{ Events []struct{ Reason string } }](t, srv, ctxPath+"/namespaces/shop/resources/Deployment/web/events/stream", "alice", "events")
	if len(got.Events) != 1 || got.Events[0].Reason != "FailedScheduling" {
		t.Errorf("events = %+v, want the Pod's FailedScheduling event", got.Events)
	}
}

func TestNamespacesStreamSendsSnapshot(t *testing.T) {
	srv := newServer(t, "", fixtureObjs...)
	got := readEvent[struct{ Namespaces []struct{ Name string } }](t, srv, ctxPath+"/namespaces/stream", "alice", "namespaces")
	if !slices.ContainsFunc(got.Namespaces, func(ns struct{ Name string }) bool { return ns.Name == "shop" }) {
		t.Errorf("namespaces = %+v, want shop", got.Namespaces)
	}
}

func TestGraphStreamSendsSnapshot(t *testing.T) {
	srv := newServer(t, "", fixtureObjs...)
	stream := api.DialStream(t, srv, ctxPath+"/namespaces/shop/graph/stream", "alice")
	if g := api.NextEvent[graph.Graph](stream, "snapshot"); len(g.Nodes) == 0 {
		t.Error("the snapshot has no nodes")
	}
	api.NextEvent[graph.Summary](stream, "summary")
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
		g := readEvent[graph.Graph](t, srv,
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
		g := readEvent[graph.Graph](t, srv,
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
		payload := readEvent[capacityNodes](t, srv,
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
	readEvent[any](t, srv, ctxPath+"/namespaces/shop/resources/Pod/web-1/log/stream?follow=false", "alice", "log")
}

// A Node owns its static pods, which are namespaced and so absent from the cluster snapshot.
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
	readEvent[any](t, srv, ctxPath+"/namespaces/"+api.ClusterScopeNamespace+"/resources/Node/cp-1/log/stream?follow=false", "alice", "log")
}

type logSource struct{ Pod, Container string }

// dumpLogs returns the source of every line up to the end of the dump.
func dumpLogs(t *testing.T, srv *httptest.Server, path, query, user string) (sources []logSource) {
	t.Helper()
	stream := api.DialStream(t, srv, path+"?follow=false"+query, user)
	for {
		event, data := stream.Next()
		if event == "done" {
			return sources
		}
		var source logSource
		if err := json.Unmarshal(data, &source); err != nil {
			t.Fatal(err)
		}
		sources = append(sources, source)
	}
}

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
	pods := map[string]bool{}
	for _, source := range dumpLogs(t, srv, ctxPath+"/namespaces/shop/resources/Deployment/web/log/stream", "", "alice") {
		pods[source.Pod] = true
	}
	if !pods["web-a"] || !pods["web-b"] {
		t.Errorf("the merged stream covers %v, want web-a and web-b", pods)
	}
}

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
	seen := map[string]bool{}
	for _, source := range dumpLogs(t, srv, ctxPath+"/namespaces/shop/resources/Pod/web-1/log/stream", "&container=__all__", "alice") {
		seen[source.Container] = true
	}
	if !seen["setup"] || !seen["app"] || !seen["sidecar"] || !seen["debugger"] {
		t.Errorf("all-containers stream tagged containers %v, want setup, app, sidecar, and debugger", seen)
	}
}

func ptr[T any](v T) *T { return &v }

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

// The cluster scope is allowed, so the request succeeds, but it must not return logs of a denied namespace.
func TestClusterScopeLogStreamRespectsNamespaceDeny(t *testing.T) {
	srv := newServer(t, denyShopLogsYAML, fixtureObjs...)
	if got := dumpLogs(t, srv, ctxPath+"/namespaces/"+api.ClusterScopeNamespace+"/resources/Pod/web-1/log/stream", "", "dev"); len(got) > 0 {
		t.Errorf("the cluster scope returned logs of %+v, which the policy denies", got)
	}
}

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
	// A test binary has no ldflags, so these are the fallbacks.
	if out.Build.Version == "" || out.Build.Commit == "" {
		t.Errorf("build = %+v, want non-empty version and commit", out.Build)
	}
}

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

// An entry that the viewer cannot open would only lead to a 403.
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

// The browser sends the viewer's cookie with a WebSocket that another site opens.
func TestStreamRejectsForeignOrigin(t *testing.T) {
	srv := newServer(t, "", fixtureObjs...)
	header := http.Header{"X-Forwarded-User": {"alice"}, "Origin": {"https://evil.example"}}
	conn, resp, err := websocket.Dial(t.Context(), srv.URL+ctxPath+"/namespaces/stream", &websocket.DialOptions{HTTPHeader: header})
	if err == nil {
		_ = conn.CloseNow()
		t.Fatal("a foreign origin opened a stream")
	}
	if resp == nil || resp.StatusCode != http.StatusForbidden {
		t.Errorf("response = %+v, want 403", resp)
	}
}
