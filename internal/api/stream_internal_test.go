package api

import (
	"context"
	"encoding/json"
	"io"
	"net/http"
	"net/http/httptest"
	"strings"
	"sync"
	"sync/atomic"
	"testing"
	"time"

	"github.com/coder/websocket"
	"github.com/coder/websocket/wsjson"
	"k8s.io/client-go/kubernetes"
	metricsversioned "k8s.io/metrics/pkg/client/clientset/versioned"

	"k8s.io/apimachinery/pkg/apis/meta/v1/unstructured"
	"k8s.io/apimachinery/pkg/runtime"

	appsv1 "k8s.io/api/apps/v1"
	corev1 "k8s.io/api/core/v1"
	metav1 "k8s.io/apimachinery/pkg/apis/meta/v1"
	"k8s.io/apimachinery/pkg/runtime/schema"
	"k8s.io/apimachinery/pkg/types"
	"k8s.io/client-go/dynamic"
	dynamicfake "k8s.io/client-go/dynamic/fake"
	"k8s.io/client-go/kubernetes/fake"
	"k8s.io/client-go/kubernetes/scheme"
	"k8s.io/client-go/rest"

	"github.com/motoki317/kd/internal/auth"
	"github.com/motoki317/kd/internal/kube/discovery"
	"github.com/motoki317/kd/internal/kube/graph"
	"github.com/motoki317/kd/internal/kube/registry"
	"github.com/motoki317/kd/internal/kube/store"
	"github.com/motoki317/kd/internal/rbac"
)

type roundTripFunc func(*http.Request) (*http.Response, error)

func (f roundTripFunc) RoundTrip(r *http.Request) (*http.Response, error) { return f(r) }

// TestStream is a client of one event stream.
type TestStream struct {
	t    *testing.T
	ctx  context.Context
	conn *websocket.Conn
}

func DialStream(t *testing.T, srv *httptest.Server, path, user string) *TestStream {
	t.Helper()
	ctx, cancel := context.WithTimeout(t.Context(), 6*time.Second)
	t.Cleanup(cancel)
	conn, _, err := websocket.Dial(ctx, srv.URL+path, &websocket.DialOptions{HTTPHeader: http.Header{"X-Forwarded-User": {user}}})
	if err != nil {
		t.Fatalf("open %s: %v", path, err)
	}
	t.Cleanup(func() { _ = conn.CloseNow() })
	conn.SetReadLimit(-1)
	return &TestStream{t, ctx, conn}
}

func (s *TestStream) Next() (event string, data json.RawMessage) {
	s.t.Helper()
	var msg struct {
		Event string
		Data  json.RawMessage
	}
	if err := wsjson.Read(s.ctx, s.conn, &msg); err != nil {
		s.t.Fatalf("read the stream: %v", err)
	}
	return msg.Event, msg.Data
}

// NextEvent skips events with other names.
func NextEvent[T any](s *TestStream, want string) (out T) {
	s.t.Helper()
	event, data := s.Next()
	for event != want {
		event, data = s.Next()
	}
	if err := json.Unmarshal(data, &out); err != nil {
		s.t.Fatalf("decode %s: %v", want, err)
	}
	return out
}

// openGraphStream returns next, which reads the data of the next event with the given name, and pods,
// which changes the namespace.
func openGraphStream(t *testing.T, metrics http.HandlerFunc) (next func(event string) string, pods testPods) {
	t.Helper()
	ctx, cancel := context.WithTimeout(t.Context(), 5*time.Second)
	metricsSrv := httptest.NewServer(metrics)
	metricsClient, err := metricsversioned.NewForConfig(&rest.Config{Host: metricsSrv.URL})
	if err != nil {
		t.Fatalf("create metrics client: %v", err)
	}
	podsGVR := schema.GroupVersionResource{Version: "v1", Resource: "pods"}
	resources := []discovery.Resource{{GVR: podsGVR, Kind: "Pod", Namespaced: true}}
	dyn := dynamicfake.NewSimpleDynamicClient(scheme.Scheme)
	pods = testPods{t, dyn.Resource(podsGVR).Namespace("shop")}
	pods.add("web-0", "web-0-uid")
	reg := registry.NewInCluster(
		registry.Clients{Typed: fake.NewSimpleClientset(), Dynamic: dyn, Metrics: metricsClient},
		store.Options{Discoverer: discovery.Static(resources)},
	)
	if err := reg.Prewarm(ctx, registry.InClusterContext); err != nil {
		t.Fatalf("prewarm registry: %v", err)
	}
	p, err := rbac.Parse(nil)
	if err != nil {
		t.Fatalf("parse policy: %v", err)
	}
	a := New(FromRegistry(reg), rbac.NewEnforcer(p))
	a.debounce = 10 * time.Millisecond
	srv := httptest.NewServer(auth.Config{UserHeader: "X-Forwarded-User"}.Middleware(a.Routes()))
	t.Cleanup(func() {
		cancel()
		srv.Close()
		metricsSrv.Close()
	})
	stream := DialStream(t, srv, "/api/v1/contexts/"+registry.InClusterContext+"/namespaces/shop/graph/stream", "alice")
	return func(event string) string {
		t.Helper()
		return string(NextEvent[json.RawMessage](stream, event))
	}, pods
}

type testPods struct {
	t      *testing.T
	client dynamic.ResourceInterface
}

func (p testPods) add(name, uid string) {
	p.t.Helper()
	pod := &unstructured.Unstructured{Object: map[string]any{
		"apiVersion": "v1", "kind": "Pod",
		"metadata": map[string]any{"namespace": "shop", "name": name, "uid": uid},
	}}
	if _, err := p.client.Create(p.t.Context(), pod, metav1.CreateOptions{}); err != nil {
		p.t.Fatalf("create pod: %v", err)
	}
}

func TestGraphStreamDoesNotWaitForMetrics(t *testing.T) {
	requested := make(chan struct{}, 1)
	next, pods := openGraphStream(t, func(_ http.ResponseWriter, r *http.Request) {
		requested <- struct{}{}
		<-r.Context().Done()
	})
	next("snapshot")
	<-requested
	pods.add("web-1", "web-1-uid")
	if patch := next("patch"); !strings.Contains(patch, "web-1") {
		t.Errorf("patch = %s, want web-1", patch)
	}
	if capacity := next("capacity"); !strings.Contains(capacity, "web-1") || strings.Contains(capacity, `"usage"`) {
		t.Errorf("capacity = %s, want web-1 and no usage", capacity)
	}
}

func TestGraphStreamPatchesReuseMetricsSample(t *testing.T) {
	var lists atomic.Int32
	next, pods := openGraphStream(t, func(w http.ResponseWriter, r *http.Request) {
		lists.Add(1)
		w.Header().Set("Content-Type", "application/json")
		if strings.HasSuffix(r.URL.Path, "/nodes") {
			_, _ = io.WriteString(w, `{"kind":"NodeMetricsList","apiVersion":"metrics.k8s.io/v1beta1","items":[]}`)
			return
		}
		_, _ = io.WriteString(w, `{"kind":"PodMetricsList","apiVersion":"metrics.k8s.io/v1beta1","items":[
			{"metadata":{"namespace":"shop","name":"web-0"},"containers":[{"name":"main","usage":{"cpu":"250m"}}]}]}`)
	})
	next("capacity")
	for _, name := range []string{"web-1", "web-2", "web-3"} {
		pods.add(name, name+"-uid")
		next("patch")
		if capacity := next("capacity"); !strings.Contains(capacity, `"web-0-uid":{"cpuMilli":250}`) {
			t.Errorf("capacity after a patch = %s, want the sampled usage", capacity)
		}
	}

	// A StatefulSet reuses the name, but the sample measured the old pod.
	if err := pods.client.Delete(t.Context(), "web-0", metav1.DeleteOptions{}); err != nil {
		t.Fatalf("delete pod: %v", err)
	}
	pods.add("web-0", "recreated-uid")
	capacity := next("capacity")
	for !strings.Contains(capacity, "recreated-uid") {
		capacity = next("capacity")
	}
	if !strings.Contains(capacity, `"usage":{"items":{}}`) {
		t.Errorf("capacity after a recreate = %s, want no usage for either web-0", capacity)
	}
	if got := lists.Load(); got != 2 {
		t.Errorf("metrics LISTs = %d after the patches, want the first sample's 2", got)
	}
}

// changingStore reports a cache change whose namespace health is the same as before.
type changingStore struct {
	Store
	changes     chan struct{}
	unsubscribe func()
}

func (s changingStore) ListNamespaces() []string                   { return []string{"shop"} }
func (s changingStore) WaitForNamespacesSync(context.Context) bool { return true }
func (s changingStore) WaitSettled(context.Context) bool           { return true }
func (s changingStore) SnapshotNamespace(string) []runtime.Object  { return nil }
func (s changingStore) APIDown() bool                              { return true }
func (s changingStore) MetricsClient() metricsversioned.Interface  { return nil }
func (s changingStore) SnapshotNodesAndPods() []runtime.Object     { return nil }
func (s changingStore) Subscribe() (<-chan struct{}, func())       { return s.changes, s.unsubscribe }

type singleContext struct {
	Contexts
	store Store
}

func (c singleContext) Get(context.Context, string) (Store, error) { return c.store, nil }

// The client overlays a live summary on the list, and only a newer list clears it.
func TestNamespacesStreamResendsUnchangedListAfterCacheChange(t *testing.T) {
	p, err := rbac.Parse(nil)
	if err != nil {
		t.Fatalf("parse policy: %v", err)
	}
	store := changingStore{changes: make(chan struct{}, 1), unsubscribe: func() {}}
	a := New(singleContext{store: store}, rbac.NewEnforcer(p))
	a.namespacesRefresh = 10 * time.Millisecond
	srv := httptest.NewServer(auth.Config{UserHeader: "X-Forwarded-User"}.Middleware(a.Routes()))
	t.Cleanup(srv.Close)

	stream := DialStream(t, srv, "/api/v1/contexts/test/namespaces/stream", "alice")
	NextEvent[any](stream, "namespaces")
	store.changes <- struct{}{}
	NextEvent[any](stream, "namespaces")
}

func TestGraphStreamReportsUnreachableAPI(t *testing.T) {
	p, err := rbac.Parse(nil)
	if err != nil {
		t.Fatalf("parse policy: %v", err)
	}
	srv := httptest.NewServer(auth.Config{UserHeader: "X-Forwarded-User"}.Middleware(New(singleContext{store: changingStore{unsubscribe: func() {}}}, rbac.NewEnforcer(p)).Routes()))
	t.Cleanup(srv.Close)
	stream := DialStream(t, srv, "/api/v1/contexts/test/namespaces/shop/graph/stream", "alice")
	if !NextEvent[graphPing](stream, "ping").APIDown {
		t.Error("the first ping does not report the outage")
	}
}

func TestStreamEndsWhenTheClientLeaves(t *testing.T) {
	p, err := rbac.Parse(nil)
	if err != nil {
		t.Fatalf("parse policy: %v", err)
	}
	unsubscribed := make(chan struct{})
	store := changingStore{unsubscribe: func() { close(unsubscribed) }}
	srv := httptest.NewServer(auth.Config{UserHeader: "X-Forwarded-User"}.Middleware(New(singleContext{store: store}, rbac.NewEnforcer(p)).Routes()))
	t.Cleanup(srv.Close)
	stream := DialStream(t, srv, "/api/v1/contexts/test/namespaces/stream", "alice")
	NextEvent[any](stream, "namespaces")
	_ = stream.conn.CloseNow()
	select {
	case <-unsubscribed:
	case <-stream.ctx.Done():
		t.Error("the stream kept its subscription")
	}
}

func TestSplitLogTimestamp(t *testing.T) {
	tests := map[string]struct {
		line     string
		wantTime string
		wantMsg  string
	}{
		"rfc3339nano prefix is split off": {
			line:     "2026-05-28T01:02:03.123456789Z hello world",
			wantTime: "2026-05-28T01:02:03.123456789Z",
			wantMsg:  "hello world",
		},
		"timezone offset prefix is split off": {
			line:     "2026-05-28T10:02:03+09:00 こんにちは",
			wantTime: "2026-05-28T10:02:03+09:00",
			wantMsg:  "こんにちは",
		},
		"a line without a timestamp is left intact": {
			line:    "plain log line without timestamp",
			wantMsg: "plain log line without timestamp",
		},
		"a non-timestamp first token is not mistaken for one": {
			line:    "INFO starting up",
			wantMsg: "INFO starting up",
		},
		"a line with no space is left intact": {
			line:    "single-token",
			wantMsg: "single-token",
		},
	}
	for name, tc := range tests {
		t.Run(name, func(t *testing.T) {
			ts, msg, _ := splitLogTimestamp(tc.line)
			if ts != tc.wantTime || msg != tc.wantMsg {
				t.Errorf("splitLogTimestamp(%q) = (%q, %q), want (%q, %q)", tc.line, ts, msg, tc.wantTime, tc.wantMsg)
			}
		})
	}
}

func TestFollowLogStreamPicksUpNewPods(t *testing.T) {
	saved := logResolveInterval
	logResolveInterval = 40 * time.Millisecond
	t.Cleanup(func() { logResolveInterval = saved })

	rsOwner := []metav1.OwnerReference{{Kind: "ReplicaSet", Name: "web-rs", UID: types.UID("rs-uid"), Controller: boolp(true)}}
	seed := []runtime.Object{
		&corev1.Namespace{ObjectMeta: metav1.ObjectMeta{Name: "shop"}},
		&appsv1.Deployment{ObjectMeta: metav1.ObjectMeta{Namespace: "shop", Name: "web", UID: "dep-uid"}},
		&appsv1.ReplicaSet{
			ObjectMeta: metav1.ObjectMeta{Namespace: "shop", Name: "web-rs", UID: "rs-uid",
				OwnerReferences: []metav1.OwnerReference{{Kind: "Deployment", Name: "web", UID: "dep-uid", Controller: boolp(true)}}},
			Spec:   appsv1.ReplicaSetSpec{Replicas: int32p(2)},
			Status: appsv1.ReplicaSetStatus{Replicas: 2},
		},
		&corev1.Pod{ObjectMeta: metav1.ObjectMeta{Namespace: "shop", Name: "web-a", UID: "pa", OwnerReferences: rsOwner}, Status: corev1.PodStatus{Phase: corev1.PodRunning}},
	}
	client := fake.NewSimpleClientset(seed...)
	dyn := dynamicfake.NewSimpleDynamicClient(scheme.Scheme, seed...)
	resources := []discovery.Resource{
		{GVR: schema.GroupVersionResource{Group: "", Version: "v1", Resource: "namespaces"}, Kind: "Namespace", Namespaced: false},
		{GVR: schema.GroupVersionResource{Group: "", Version: "v1", Resource: "pods"}, Kind: "Pod", Namespaced: true},
		{GVR: schema.GroupVersionResource{Group: "apps", Version: "v1", Resource: "deployments"}, Kind: "Deployment", Namespaced: true},
		{GVR: schema.GroupVersionResource{Group: "apps", Version: "v1", Resource: "replicasets"}, Kind: "ReplicaSet", Namespaced: true},
	}
	opts := store.Options{Discoverer: discovery.Static(resources)}
	reg := registry.NewInCluster(registry.Clients{Typed: client, Dynamic: dyn}, opts)
	ctx, cancel := context.WithCancel(context.Background())
	t.Cleanup(cancel)
	if err := reg.Prewarm(ctx, registry.InClusterContext); err != nil {
		t.Fatalf("prewarm registry: %v", err)
	}
	p, err := rbac.Parse(nil)
	if err != nil {
		t.Fatalf("parse policy: %v", err)
	}
	srv := httptest.NewServer(auth.Config{UserHeader: "X-Forwarded-User"}.Middleware(New(FromRegistry(reg), rbac.NewEnforcer(p)).Routes()))
	t.Cleanup(srv.Close)

	stream := DialStream(t, srv, "/api/v1/contexts/"+registry.InClusterContext+"/namespaces/shop/resources/Deployment/web/log/stream", "alice")
	if line := NextEvent[logLine](stream, "log"); line.Pod != "web-a" {
		t.Fatalf("first line is from %s, want web-a", line.Pod)
	}
	// The dynamic fake feeds the informer, and the typed fake serves the logs.
	webB := &corev1.Pod{ObjectMeta: metav1.ObjectMeta{Namespace: "shop", Name: "web-b", UID: "pb", OwnerReferences: rsOwner}, Status: corev1.PodStatus{Phase: corev1.PodRunning}}
	if _, err := client.CoreV1().Pods("shop").Create(ctx, webB, metav1.CreateOptions{}); err != nil {
		t.Fatalf("create web-b (typed): %v", err)
	}
	webBU := &unstructured.Unstructured{Object: map[string]any{
		"apiVersion": "v1", "kind": "Pod",
		"metadata": map[string]any{
			"namespace": "shop", "name": "web-b", "uid": "pb",
			"ownerReferences": []any{map[string]any{"kind": "ReplicaSet", "name": "web-rs", "uid": "rs-uid", "controller": true, "apiVersion": "apps/v1"}},
		},
		"status": map[string]any{"phase": "Running"},
	}}
	podGVR := schema.GroupVersionResource{Group: "", Version: "v1", Resource: "pods"}
	if _, err := dyn.Resource(podGVR).Namespace("shop").Create(ctx, webBU, metav1.CreateOptions{}); err != nil {
		t.Fatalf("create web-b (dynamic): %v", err)
	}
	for NextEvent[logLine](stream, "log").Pod != "web-b" {
	}
}

type stubLogStore struct {
	Store
	objs                 func() []runtime.Object
	snapshotNamespace    func(string) []runtime.Object
	snapshotNodesAndPods func() []runtime.Object
	client               kubernetes.Interface
}

func (s *stubLogStore) SnapshotNamespace(ns string) []runtime.Object {
	if s.snapshotNamespace != nil {
		return s.snapshotNamespace(ns)
	}
	return s.objs()
}
func (s *stubLogStore) SnapshotNodesAndPods() []runtime.Object {
	return s.snapshotNodesAndPods()
}
func (s *stubLogStore) Client() kubernetes.Interface { return s.client }

func TestSuperviseLogStreamsSeparatesSameNamedPodsByNamespace(t *testing.T) {
	requests := make(chan string, 8)
	httpClient := &http.Client{Transport: roundTripFunc(func(r *http.Request) (*http.Response, error) {
		requests <- r.URL.Path
		return &http.Response{
			StatusCode: http.StatusOK,
			Header:     http.Header{"Content-Type": []string{"text/plain"}},
			Body:       io.NopCloser(strings.NewReader("")),
			Request:    r,
		}, nil
	})}

	client, err := kubernetes.NewForConfigAndClient(&rest.Config{Host: "https://example.invalid"}, httpClient)
	if err != nil {
		t.Fatalf("create Kubernetes client: %v", err)
	}
	node := &corev1.Node{ObjectMeta: metav1.ObjectMeta{Name: "node-a", UID: "node-a-uid"}}
	ownedPod := func(ns, uid string) *corev1.Pod {
		return &corev1.Pod{
			ObjectMeta: metav1.ObjectMeta{
				Namespace: ns, Name: "agent", UID: types.UID(uid),
				OwnerReferences: []metav1.OwnerReference{{
					APIVersion: "v1", Kind: "Node", Name: node.Name, UID: node.UID, Controller: boolp(true),
				}},
			},
			Spec:   corev1.PodSpec{Containers: []corev1.Container{{Name: "main"}}},
			Status: corev1.PodStatus{Phase: corev1.PodRunning},
		}
	}
	podA := ownedPod("team-a", "agent-a-uid")
	podB := ownedPod("team-b", "agent-b-uid")
	st := &stubLogStore{
		snapshotNamespace:    func(string) []runtime.Object { return []runtime.Object{node} },
		snapshotNodesAndPods: func() []runtime.Object { return []runtime.Object{node, podA, podB} },
		client:               client,
	}

	ctx, cancel := context.WithCancel(context.Background())
	t.Cleanup(cancel)
	lines := make(chan logLine, 2)
	go superviseLogStreams(ctx, st, ClusterScopeNamespace, "Node", node.Name, "", false, nil, func(string) bool { return true }, lines, nil)

	want := map[string]bool{
		"/api/v1/namespaces/team-a/pods/agent/log": false,
		"/api/v1/namespaces/team-b/pods/agent/log": false,
	}
	timer := time.NewTimer(2 * time.Second)
	defer timer.Stop()
	for {
		allSeen := true
		for _, seen := range want {
			allSeen = allSeen && seen
		}
		if allSeen {
			return
		}
		select {
		case path := <-requests:
			if _, ok := want[path]; ok {
				want[path] = true
			}
		case <-timer.C:
			t.Fatalf("log requests = %v, want both namespace-qualified paths", want)
		}
	}
}

func TestSuperviseLogStreamsReportsResourceGone(t *testing.T) {
	saved := logResolveInterval
	logResolveInterval = 20 * time.Millisecond
	t.Cleanup(func() { logResolveInterval = saved })

	pod := &corev1.Pod{ObjectMeta: metav1.ObjectMeta{Namespace: "shop", Name: "web-a", UID: "pa"}, Status: corev1.PodStatus{Phase: corev1.PodRunning}}
	dep := &appsv1.Deployment{ObjectMeta: metav1.ObjectMeta{Namespace: "shop", Name: "web", UID: "dep-uid"}}
	var mu sync.Mutex
	snapshot := []runtime.Object{pod}
	st := &stubLogStore{
		objs: func() []runtime.Object {
			mu.Lock()
			defer mu.Unlock()
			return append([]runtime.Object(nil), snapshot...)
		},
		client: fake.NewSimpleClientset(pod),
	}
	setSnapshot := func(objs ...runtime.Object) {
		mu.Lock()
		snapshot = objs
		mu.Unlock()
	}

	ctx, cancel := context.WithCancel(context.Background())
	t.Cleanup(cancel)
	lines := make(chan logLine, 64)
	gone := make(chan struct{}, 1)
	go superviseLogStreams(ctx, st, "shop", "Pod", "web-a", "", false, nil, func(string) bool { return true }, lines, gone)
	go func() { // drain, so that streamers do not block
		for {
			select {
			case <-ctx.Done():
				return
			case <-lines:
			}
		}
	}()

	expectGone := func(want bool, what string) {
		t.Helper()
		select {
		case <-gone:
			if !want {
				t.Fatalf("unexpected gone signal: %s", what)
			}
		case <-time.After(400 * time.Millisecond):
			if want {
				t.Fatalf("no gone signal: %s", what)
			}
		}
	}

	expectGone(false, "resource present and streaming")
	setSnapshot()
	expectGone(true, "resource deleted from the snapshot")
	expectGone(false, "gone fires once per transition, not every tick")
	setSnapshot(pod)
	expectGone(false, "resource back")
	setSnapshot()
	expectGone(true, "second deletion")

	// A workload without pods is normal during a rollout.
	cancel()
	ctx2, cancel2 := context.WithCancel(context.Background())
	t.Cleanup(cancel2)
	gone2 := make(chan struct{}, 1)
	setSnapshot(dep)
	go superviseLogStreams(ctx2, st, "shop", "Deployment.apps", "web", "", false, nil, func(string) bool { return true }, lines, gone2)
	select {
	case <-gone2:
		t.Fatal("gone fired for a zero-pod gap with the resource still present")
	case <-time.After(150 * time.Millisecond):
	}
}

func TestJoinUsageCoversOnlyTheSnapshot(t *testing.T) {
	obj := func(kind, ns, name, uid string) *unstructured.Unstructured {
		u := &unstructured.Unstructured{Object: map[string]any{"apiVersion": "v1", "kind": kind}}
		u.SetNamespace(ns)
		u.SetName(name)
		u.SetUID(types.UID(uid))
		return u
	}
	snapshot := []runtime.Object{
		obj("Pod", "shop", "web", "pod-uid"),
		obj("Pod", "shop", "unmeasured", "unmeasured-uid"),
		obj("Pod", "shop", "ghost", ""),
		obj("Node", "", "worker-1", "node-uid"),
		&corev1.Pod{}, // not unstructured
	}
	sample := &graph.Usage{Items: map[string]graph.ResourceUsage{
		usageKey("shop", "web"):   {CPUMilli: 1},
		usageKey("shop", "ghost"): {CPUMilli: 2},
		usageKey("team-b", "web"): {CPUMilli: 3}, // outside the viewer's snapshot
		usageKey("", "worker-1"):  {CPUMilli: 4},
	}}
	resolved := joinUsage(sample, snapshot, usageKeyOf)
	got := resolved.Items
	if len(got) != 2 || got["pod-uid"].CPUMilli != 1 || got["node-uid"].CPUMilli != 4 {
		t.Errorf("joined usage = %+v, want only shop/web and worker-1", got)
	}
	// Pods can finish or disappear while later payloads reuse the resolved usage.
	if later := joinUsage(resolved, snapshot[3:], uidOf).Items; len(later) != 1 || later["node-uid"].CPUMilli != 4 {
		t.Errorf("reused usage = %+v, want only worker-1", later)
	}
	if joinUsage(nil, snapshot, usageKeyOf) != nil {
		t.Error("no sample must stay distinct from an empty one")
	}
}

func TestStoppedPod(t *testing.T) {
	pod := func(phase string) *unstructured.Unstructured {
		return &unstructured.Unstructured{Object: map[string]any{
			"apiVersion": "v1", "kind": "Pod",
			"metadata": map[string]any{"name": "p"},
			"status":   map[string]any{"phase": phase},
		}}
	}
	node := &unstructured.Unstructured{Object: map[string]any{
		"apiVersion": "v1", "kind": "Node", "metadata": map[string]any{"name": "n"},
	}}
	cases := []struct {
		name string
		obj  runtime.Object
		want bool
	}{
		{"running pod kept", pod("Running"), false},
		{"pending pod kept", pod("Pending"), false},
		{"succeeded pod dropped", pod("Succeeded"), true},
		{"failed pod dropped", pod("Failed"), true},
		{"node never stopped", node, false},
		{"typed failed pod dropped", &corev1.Pod{Status: corev1.PodStatus{Phase: corev1.PodFailed}}, true},
		{"typed running pod kept", &corev1.Pod{Status: corev1.PodStatus{Phase: corev1.PodRunning}}, false},
	}
	for _, c := range cases {
		if got := stoppedPod(c.obj); got != c.want {
			t.Errorf("%s: stoppedPod = %v, want %v", c.name, got, c.want)
		}
	}
}

func TestAuthorizedLogSourcePodsCachesNamespacePermission(t *testing.T) {
	obj := func(kind, ns, name string) *unstructured.Unstructured {
		return &unstructured.Unstructured{Object: map[string]any{
			"apiVersion": "v1", "kind": kind,
			"metadata": map[string]any{"namespace": ns, "name": name, "uid": name + "-uid"},
		}}
	}
	allowedA := obj("Pod", "team-a", "allowed-a")
	customPod := &unstructured.Unstructured{Object: map[string]any{
		"apiVersion": "example.io/v1", "kind": "Pod",
		"metadata": map[string]any{"namespace": "team-a", "name": "custom-a", "uid": "custom-a-uid"},
	}}
	objs := []runtime.Object{
		allowedA,
		obj("Pod", "team-a", "allowed-b"),
		customPod,
		obj("Pod", "team-b", "denied-a"),
		obj("Node", "", "node-a"),
	}
	calls := map[string]int{}
	got := authorizedLogSourcePods(objs, func(ns string) bool {
		calls[ns]++
		return ns == "team-a"
	})

	if len(got) != 2 || got[0] != allowedA {
		t.Errorf("authorized sources = %v, want the two original team-a pod objects", got)
	}
	if calls["team-a"] != 1 || calls["team-b"] != 1 || len(calls) != 2 {
		t.Errorf("permission checks = %v, want one per pod namespace", calls)
	}
}

func boolp(b bool) *bool    { return &b }
func int32p(i int32) *int32 { return &i }
