package api

import (
	"bufio"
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

// openGraphStream serves the shop graph over a real metrics client that talks to metrics. next returns
// the data of the next event with the given name; pods changes the namespace.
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
	req, err := http.NewRequestWithContext(ctx, http.MethodGet,
		srv.URL+"/api/v1/contexts/"+registry.InClusterContext+"/namespaces/shop/graph/stream", nil)
	if err != nil {
		t.Fatalf("create graph stream request: %v", err)
	}
	req.Header.Set("X-Forwarded-User", "alice")
	resp, err := http.DefaultClient.Do(req)
	if err != nil {
		t.Fatalf("open graph stream: %v", err)
	}
	t.Cleanup(func() {
		cancel()
		_ = resp.Body.Close()
		srv.Close()
		metricsSrv.Close()
	})
	sc := bufio.NewScanner(resp.Body)
	return func(event string) string {
		t.Helper()
		for sc.Scan() {
			if sc.Text() == "event: "+event && sc.Scan() {
				return strings.TrimPrefix(sc.Text(), "data: ")
			}
		}
		t.Fatalf("stream ended before a %s event: %v", event, sc.Err())
		return ""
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
	changes chan struct{}
}

func (s changingStore) ListNamespaces() []string                   { return []string{"shop"} }
func (s changingStore) WaitForNamespacesSync(context.Context) bool { return true }
func (s changingStore) WaitSettled(context.Context) bool           { return true }
func (s changingStore) SnapshotNamespace(string) []runtime.Object  { return nil }
func (s changingStore) Subscribe() (<-chan struct{}, func())       { return s.changes, func() {} }

type singleContext struct {
	Contexts
	store Store
}

func (c singleContext) Get(context.Context, string) (Store, error) { return c.store, nil }

// A viewer's live summary can move away from the last list and stay cached after the namespace recovers.
// Only another list corrects it, so an unchanged list must still be sent after a cache change.
func TestNamespacesStreamResendsUnchangedListAfterCacheChange(t *testing.T) {
	p, err := rbac.Parse(nil)
	if err != nil {
		t.Fatalf("parse policy: %v", err)
	}
	store := changingStore{changes: make(chan struct{}, 1)}
	a := New(singleContext{store: store}, rbac.NewEnforcer(p))
	a.namespacesRefresh = 10 * time.Millisecond
	srv := httptest.NewServer(auth.Config{UserHeader: "X-Forwarded-User"}.Middleware(a.Routes()))
	t.Cleanup(srv.Close)

	ctx, cancel := context.WithTimeout(context.Background(), 2*time.Second)
	defer cancel()
	req, err := http.NewRequestWithContext(ctx, http.MethodGet, srv.URL+"/api/v1/contexts/test/namespaces/stream", nil)
	if err != nil {
		t.Fatalf("create namespaces stream request: %v", err)
	}
	req.Header.Set("X-Forwarded-User", "alice")
	resp, err := http.DefaultClient.Do(req)
	if err != nil {
		t.Fatalf("open namespaces stream: %v", err)
	}
	defer resp.Body.Close()

	lists := 0
	sc := bufio.NewScanner(resp.Body)
	for lists < 2 && sc.Scan() {
		if sc.Text() == "event: namespaces" {
			lists++
			if lists == 1 {
				store.changes <- struct{}{}
			}
		}
	}
	if lists != 2 {
		t.Errorf("namespaces events = %d, want 2: the initial list and one after the cache change", lists)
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

// TestFollowLogStreamPicksUpNewPods guards the mid-rollout fix: a follow stream must attach to a
// descendant pod created after the stream opened (a rollout's new ReplicaSet pods), not just the
// pods present at connect time. It shortens logResolveInterval so the supervisor re-resolves fast.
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

	reqCtx, reqCancel := context.WithTimeout(context.Background(), 6*time.Second)
	defer reqCancel()
	req, _ := http.NewRequestWithContext(reqCtx, http.MethodGet, srv.URL+"/api/v1/contexts/"+registry.InClusterContext+"/namespaces/shop/resources/Deployment/web/log/stream", nil)
	req.Header.Set("X-Forwarded-User", "alice")
	resp, err := http.DefaultClient.Do(req)
	if err != nil {
		t.Fatalf("log stream request: %v", err)
	}
	defer resp.Body.Close()

	createdB := false
	sawA, sawB := false, false
	sc := bufio.NewScanner(resp.Body)
	for sc.Scan() {
		line := sc.Text()
		if !strings.HasPrefix(line, "data: ") {
			continue
		}
		var ll struct{ Pod string }
		if json.Unmarshal([]byte(strings.TrimPrefix(line, "data: ")), &ll) != nil {
			continue
		}
		switch ll.Pod {
		case "web-a":
			sawA = true
			// Only after the stream is live and following web-a, roll out a second pod.
			if !createdB {
				createdB = true
				// Create web-b on BOTH fakes: the dynamic client drives the store's
				// informer (so the supervisor's re-resolve picks it up), the typed
				// client drives Pod.GetLogs() (so the streamer can actually open a log
				// stream once we attach).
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
			}
		case "web-b":
			sawB = true
		}
		if sawA && sawB {
			reqCancel() // got what we came for; stop the (never-ending) follow stream
			break
		}
	}
	if !sawA || !sawB {
		t.Errorf("follow stream saw web-a=%v web-b=%v, want both (pod created mid-stream must join)", sawA, sawB)
	}
}

// stubLogStore satisfies the Store methods superviseLogStreams touches; objs() controls the
// namespace snapshot per call, so tests can mutate the "cluster" deterministically without informer
// plumbing or provide the separate cluster-wide source snapshot used by cluster-scope log resolution.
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

// TestSuperviseLogStreamsReportsResourceGone guards the deleted-while-tailing fix: when the tailed
// resource itself vanishes from the snapshot, the supervisor signals `gone` (once per transition) so
// the viewer can render a terminal state instead of "waiting for log output…" forever. A zero-pod
// gap with the resource still PRESENT stays silent — the mid-rollout tolerance.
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
	go func() { // drain so streamers never block on the lines channel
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
	setSnapshot() // the pod is deleted while tailing
	expectGone(true, "resource deleted from the snapshot")
	expectGone(false, "gone fires once per transition, not every tick")
	setSnapshot(pod) // a same-name re-create resumes streaming…
	expectGone(false, "resource back")
	setSnapshot() // …and a second deletion is a new transition
	expectGone(true, "second deletion")

	// Zero pods with the resource still present is the mid-rollout gap — silent by design.
	cancel()
	ctx2, cancel2 := context.WithCancel(context.Background())
	t.Cleanup(cancel2)
	gone2 := make(chan struct{}, 1)
	setSnapshot(dep) // Deployment exists, no pods yet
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
		&corev1.Pod{}, // not unstructured: skipped, must not panic
	}
	sample := &graph.Usage{Items: map[string]graph.ResourceUsage{
		usageKey("shop", "web"):   {CPUMilli: 1},
		usageKey("shop", "ghost"): {CPUMilli: 2},
		usageKey("team-b", "web"): {CPUMilli: 3}, // a namespace outside the viewer's snapshot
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

// TestWriteHeartbeatEmitsDispatchablePing guards the sidebar-desync fix: the SSE keep-alive must be a
// dispatchable `ping` EVENT, not a comment. EventSource never surfaces comment lines to JS, so a
// comment keep-alive can't let the client tell a silently-stalled connection from a quiet one. The
// event MUST carry a `data:` line — the SSE spec dispatches an event only when its data buffer is
// non-empty, so a bare `event: ping` would be parsed and silently dropped.
func TestWriteHeartbeatEmitsDispatchablePing(t *testing.T) {
	rec := httptest.NewRecorder()
	if !writeHeartbeat(rec) {
		t.Fatal("writeHeartbeat reported failure")
	}
	got := rec.Body.String()
	if !strings.Contains(got, "event: ping\n") {
		t.Errorf("heartbeat missing `event: ping` line: %q", got)
	}
	// Dispatchability: a data line with a NON-EMPTY buffer. A `data: \n` (empty value) parses but does
	// not dispatch, so pin the exact `{}` payload — a regression that empties the buffer must fail here.
	if !strings.Contains(got, "\ndata: {}\n") {
		t.Errorf("heartbeat lacks a non-empty `data:` line, so EventSource would not dispatch it: %q", got)
	}
	if strings.HasPrefix(strings.TrimSpace(got), ":") {
		t.Errorf("heartbeat is an SSE comment, which EventSource never surfaces to JS: %q", got)
	}
}

func boolp(b bool) *bool    { return &b }
func int32p(i int32) *int32 { return &i }
