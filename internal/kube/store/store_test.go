package store

import (
	"context"
	"errors"
	"net/http"
	"net/http/httptest"
	"slices"
	"sync"
	"sync/atomic"
	"testing"
	"testing/synctest"
	"time"

	apierrors "k8s.io/apimachinery/pkg/api/errors"
	metav1 "k8s.io/apimachinery/pkg/apis/meta/v1"
	"k8s.io/apimachinery/pkg/apis/meta/v1/unstructured"
	"k8s.io/apimachinery/pkg/runtime"
	"k8s.io/apimachinery/pkg/runtime/schema"
	dynamicfake "k8s.io/client-go/dynamic/fake"
	"k8s.io/client-go/kubernetes"
	"k8s.io/client-go/kubernetes/fake"
	"k8s.io/client-go/kubernetes/scheme"
	"k8s.io/client-go/rest"
	k8stesting "k8s.io/client-go/testing"
	"k8s.io/client-go/tools/cache"

	"github.com/motoki317/kd/internal/kube"
	"github.com/motoki317/kd/internal/kube/discovery"
)

var fixedResources = []discovery.Resource{
	{GVR: schema.GroupVersionResource{Group: "", Version: "v1", Resource: "namespaces"}, Kind: "Namespace", Namespaced: false},
	{GVR: schema.GroupVersionResource{Group: "", Version: "v1", Resource: "nodes"}, Kind: "Node", Namespaced: false},
	{GVR: schema.GroupVersionResource{Group: "", Version: "v1", Resource: "pods"}, Kind: "Pod", Namespaced: true},
	{GVR: schema.GroupVersionResource{Group: "", Version: "v1", Resource: "serviceaccounts"}, Kind: "ServiceAccount", Namespaced: true},
	{GVR: schema.GroupVersionResource{Group: "apps", Version: "v1", Resource: "deployments"}, Kind: "Deployment", Namespaced: true},
	{GVR: schema.GroupVersionResource{Group: "rbac.authorization.k8s.io", Version: "v1", Resource: "rolebindings"}, Kind: "RoleBinding", Namespaced: true},
	{GVR: schema.GroupVersionResource{Group: "rbac.authorization.k8s.io", Version: "v1", Resource: "clusterroles"}, Kind: "ClusterRole", Namespaced: false},
	{GVR: schema.GroupVersionResource{Group: "rbac.authorization.k8s.io", Version: "v1", Resource: "clusterrolebindings"}, Kind: "ClusterRoleBinding", Namespaced: false},
}

func uns(apiVersion, kind, namespace, name, uid string, extra map[string]any) *unstructured.Unstructured {
	obj := map[string]any{
		"apiVersion": apiVersion,
		"kind":       kind,
		"metadata": map[string]any{
			"name": name,
		},
	}
	if namespace != "" {
		obj["metadata"].(map[string]any)["namespace"] = namespace
	}
	if uid != "" {
		obj["metadata"].(map[string]any)["uid"] = uid
	}
	for k, v := range extra {
		obj[k] = v
	}
	return &unstructured.Unstructured{Object: obj}
}

func ns(name string) *unstructured.Unstructured {
	return uns("v1", "Namespace", "", name, "ns-"+name, nil)
}

func pod(namespace, name, nodeName string) *unstructured.Unstructured {
	return uns("v1", "Pod", namespace, name, "pod-"+name, map[string]any{
		"spec": map[string]any{"nodeName": nodeName},
	})
}

func node(name string) *unstructured.Unstructured {
	return uns("v1", "Node", "", name, "node-"+name, nil)
}

func deployment(namespace, name string) *unstructured.Unstructured {
	return uns("apps/v1", "Deployment", namespace, name, "dep-"+name, nil)
}

func serviceAccount(namespace, name string) *unstructured.Unstructured {
	return uns("v1", "ServiceAccount", namespace, name, "sa-"+namespace+"-"+name, nil)
}

func clusterRole(name string) *unstructured.Unstructured {
	return uns("rbac.authorization.k8s.io/v1", "ClusterRole", "", name, "cr-"+name, nil)
}

func saSubject(namespace, name string) map[string]any {
	return map[string]any{"kind": "ServiceAccount", "namespace": namespace, "name": name}
}

func anySlice(ms []map[string]any) []any {
	out := make([]any, len(ms))
	for i, m := range ms {
		out[i] = m
	}
	return out
}

func roleBinding(namespace, name, refKind, refName string, subjects ...map[string]any) *unstructured.Unstructured {
	return uns("rbac.authorization.k8s.io/v1", "RoleBinding", namespace, name, "rb-"+name, map[string]any{
		"roleRef":  map[string]any{"apiGroup": "rbac.authorization.k8s.io", "kind": refKind, "name": refName},
		"subjects": anySlice(subjects),
	})
}

func clusterRoleBinding(name, refName string, subjects ...map[string]any) *unstructured.Unstructured {
	return uns("rbac.authorization.k8s.io/v1", "ClusterRoleBinding", "", name, "crb-"+name, map[string]any{
		"roleRef":  map[string]any{"apiGroup": "rbac.authorization.k8s.io", "kind": "ClusterRole", "name": refName},
		"subjects": anySlice(subjects),
	})
}

func crd(group, plural string) *unstructured.Unstructured {
	return &unstructured.Unstructured{Object: map[string]any{
		"apiVersion": "apiextensions.k8s.io/v1",
		"kind":       "CustomResourceDefinition",
		"metadata":   map[string]any{"name": plural + "." + group},
		"spec": map[string]any{
			"group": group,
			"names": map[string]any{"plural": plural},
		},
	}}
}

func startTestStore(t *testing.T, objs ...runtime.Object) *Cache {
	t.Helper()
	dynClient := dynamicfake.NewSimpleDynamicClient(scheme.Scheme, objs...)
	c := New(fake.NewSimpleClientset(), dynClient, nil, Options{Discoverer: discovery.Static(fixedResources)})
	ctx, cancel := context.WithTimeout(context.Background(), 5*time.Second)
	t.Cleanup(cancel)
	if err := c.Start(ctx); err != nil {
		t.Fatalf("start store: %v", err)
	}
	// Start does not wait for the initial sync.
	c.WaitSettled(ctx)
	// Shutdown waits for the goroutines; canceling ctx alone would let them pile up across tests.
	t.Cleanup(func() { c.Shutdown() })
	return c
}

func TestWaitSettledIgnoresForbiddenKind(t *testing.T) {
	synctest.Test(t, func(t *testing.T) {
		dyn := dynamicfake.NewSimpleDynamicClient(scheme.Scheme, ns("alpha"))
		dyn.PrependReactor("list", "serviceaccounts", func(k8stesting.Action) (bool, runtime.Object, error) {
			return true, nil, apierrors.NewForbidden(schema.GroupResource{Resource: "serviceaccounts"}, "", nil)
		})
		c := New(fake.NewSimpleClientset(), dyn, nil, Options{Discoverer: discovery.Static(fixedResources)})
		if err := c.Start(t.Context()); err != nil {
			t.Fatalf("start: %v", err)
		}
		defer c.Shutdown()
		ctx, cancel := context.WithTimeout(t.Context(), 2*time.Second)
		defer cancel()
		if !c.WaitSettled(ctx) {
			t.Error("a forbidden kind held the wait until its deadline")
		}
		if got := c.ListNamespaces(); !slices.Equal(got, []string{"alpha"}) {
			t.Errorf("namespaces = %v after settling, want the readable kinds synced", got)
		}
	})
}

func TestStoreListNamespaces(t *testing.T) {
	c := startTestStore(t, ns("alpha"), ns("beta"))
	got := c.ListNamespaces()
	if want := []string{"alpha", "beta"}; !slices.Equal(got, want) {
		t.Errorf("ListNamespaces() = %v, want %v", got, want)
	}
}

func TestStoreSnapshotNamespaceFiltersByNamespace(t *testing.T) {
	c := startTestStore(t,
		ns("alpha"), ns("beta"),
		deployment("alpha", "web"),
		pod("alpha", "web-1", "node-1"),
		pod("beta", "other-1", "node-1"),
	)
	objs := c.SnapshotNamespace("alpha")

	kinds := kindCounts(objs)
	if kinds["Deployment"] != 1 {
		t.Errorf("want 1 Deployment in alpha snapshot, got %d", kinds["Deployment"])
	}
	if kinds["Pod"] != 1 {
		t.Errorf("want 1 Pod in alpha snapshot, got %d", kinds["Pod"])
	}
	for _, o := range objs {
		u := o.(*unstructured.Unstructured)
		if u.GetNamespace() == "beta" {
			t.Errorf("snapshot of alpha leaked a beta resource: %s/%s", u.GetKind(), u.GetName())
		}
	}
}

func TestStoreSnapshotExcludesNodeFromNamespace(t *testing.T) {
	// The namespace graph draws no edge from a pod to its Node, so the Node would be an isolated card.
	c := startTestStore(t,
		ns("alpha"),
		node("node-1"),
		pod("alpha", "web-1", "node-1"),
	)
	objs := c.SnapshotNamespace("alpha")
	kinds := kindCounts(objs)
	if kinds["Node"] != 0 {
		t.Errorf("Node must not ride along into a namespace snapshot, got %d", kinds["Node"])
	}
	if kinds["Pod"] != 1 {
		t.Errorf("the referencing Pod should still be in the snapshot, got %d", kinds["Pod"])
	}
}

func TestStoreSnapshotNodesAndPods(t *testing.T) {
	c := startTestStore(t,
		ns("alpha"), ns("beta"),
		node("node-1"), node("node-2"),
		deployment("alpha", "web"),
		pod("alpha", "web-1", "node-1"),
		pod("beta", "other-1", "node-2"),
	)
	objs := c.SnapshotNodesAndPods()
	kinds := kindCounts(objs)
	if kinds["Node"] != 2 {
		t.Errorf("want both Nodes, got %d", kinds["Node"])
	}
	if kinds["Pod"] != 2 {
		t.Errorf("want both pods across alpha+beta (cluster-wide), got %d", kinds["Pod"])
	}
	if kinds["Deployment"] != 0 || kinds["Namespace"] != 0 {
		t.Errorf("only Nodes+Pods belong in the capacity snapshot, got %v", kinds)
	}
}

func TestStoreSnapshotClusterSentinel(t *testing.T) {
	c := startTestStore(t,
		ns("alpha"),
		node("node-1"),
		pod("alpha", "web-1", "node-1"),
	)
	kinds := kindCounts(c.SnapshotNamespace(kube.ClusterScope))
	if kinds["Node"] != 1 {
		t.Errorf("want 1 Node in cluster snapshot, got %d", kinds["Node"])
	}
	if kinds["Namespace"] != 1 {
		t.Errorf("want 1 Namespace in cluster snapshot, got %d", kinds["Namespace"])
	}
	if kinds["Pod"] != 0 {
		t.Errorf("Pods are namespaced and should not appear in cluster snapshot, got %d", kinds["Pod"])
	}
}

func hasObject(objs []runtime.Object, kind, name string) bool {
	for _, o := range objs {
		u, ok := o.(*unstructured.Unstructured)
		if ok && u.GetKind() == kind && u.GetName() == name {
			return true
		}
	}
	return false
}

func TestStoreSnapshotRideAlongRoleBindingClusterRole(t *testing.T) {
	// The binding's edge needs the ClusterRole as its other end.
	c := startTestStore(t,
		ns("alpha"),
		serviceAccount("alpha", "deployer"),
		clusterRole("view"),
		roleBinding("alpha", "deployer-view", "ClusterRole", "view", saSubject("alpha", "deployer")),
	)
	objs := c.SnapshotNamespace("alpha")
	if !hasObject(objs, "ClusterRole", "view") {
		t.Error("a ClusterRole referenced by a namespaced RoleBinding's roleRef should ride along")
	}
}

func TestStoreSnapshotRideAlongClusterRoleBindingForNamespaceSA(t *testing.T) {
	// The binding names the ServiceAccount, so it is found in reverse, and its ClusterRole one hop later.
	c := startTestStore(t,
		ns("alpha"),
		serviceAccount("alpha", "deployer"),
		clusterRole("admin"),
		clusterRoleBinding("deployer-admin", "admin", saSubject("alpha", "deployer")),
	)
	objs := c.SnapshotNamespace("alpha")
	if !hasObject(objs, "ClusterRoleBinding", "deployer-admin") {
		t.Error("a ClusterRoleBinding binding a namespace's ServiceAccount should ride along")
	}
	if !hasObject(objs, "ClusterRole", "admin") {
		t.Error("the ClusterRole a rode-along ClusterRoleBinding grants should ride along (second hop)")
	}
}

func TestStoreSnapshotRideAlongClusterScopedRBACStaysOut(t *testing.T) {
	c := startTestStore(t,
		ns("alpha"), ns("beta"),
		serviceAccount("alpha", "deployer"),
		serviceAccount("beta", "other"),
		clusterRole("admin"),  // bound only to beta's SA
		clusterRole("unused"), // referenced by nothing
		clusterRoleBinding("other-admin", "admin", saSubject("beta", "other")),
		roleBinding("alpha", "deployer-edit", "Role", "edit", saSubject("alpha", "deployer")),
	)
	objs := c.SnapshotNamespace("alpha")
	if hasObject(objs, "ClusterRoleBinding", "other-admin") {
		t.Error("a ClusterRoleBinding for another namespace's SA must not ride along")
	}
	if hasObject(objs, "ClusterRole", "admin") {
		t.Error("a ClusterRole bound only to another namespace's SA must not ride along")
	}
	if hasObject(objs, "ClusterRole", "unused") {
		t.Error("an unreferenced ClusterRole must not ride along")
	}
}

func TestAPIDownFollowsTheAPIServer(t *testing.T) {
	var status atomic.Int32
	status.Store(http.StatusOK)
	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, _ *http.Request) {
		w.WriteHeader(int(status.Load()))
		_, _ = w.Write([]byte("{}"))
	}))
	defer srv.Close()
	c := New(kubernetes.NewForConfigOrDie(&rest.Config{Host: srv.URL}), dynamicfake.NewSimpleDynamicClient(scheme.Scheme), nil, Options{Discoverer: discovery.Static(nil)})
	go c.probeAPI(50 * time.Millisecond)
	defer c.stop()

	for _, step := range []struct {
		status int
		down   bool
	}{{http.StatusInternalServerError, true}, {http.StatusOK, false}, {http.StatusUnauthorized, true}, {http.StatusForbidden, false}} {
		status.Store(int32(step.status))
		deadline := time.Now().Add(5 * time.Second)
		for c.APIDown() != step.down {
			if time.Now().After(deadline) {
				t.Fatalf("status %d: APIDown = %v, want %v", step.status, !step.down, step.down)
			}
			time.Sleep(5 * time.Millisecond)
		}
	}
}

func TestStoreSubscribeReceivesChange(t *testing.T) {
	dynClient := dynamicfake.NewSimpleDynamicClient(scheme.Scheme, ns("alpha"))
	c := New(fake.NewSimpleClientset(), dynClient, nil, Options{Discoverer: discovery.Static(fixedResources)})
	ctx, cancel := context.WithTimeout(context.Background(), 5*time.Second)
	t.Cleanup(cancel)
	if err := c.Start(ctx); err != nil {
		t.Fatalf("start: %v", err)
	}

	ch, unsubscribe := c.Subscribe()
	defer unsubscribe()

	podGVR := schema.GroupVersionResource{Group: "", Version: "v1", Resource: "pods"}
	if _, err := dynClient.Resource(podGVR).Namespace("alpha").Create(ctx, pod("alpha", "new", "node-1"), metav1.CreateOptions{}); err != nil {
		t.Fatalf("create pod: %v", err)
	}
	select {
	case <-ch:
	case <-time.After(signalWait):
		t.Fatal("did not receive change signal after pod creation")
	}

	c.notify()
	unsubscribe()
	for {
		select {
		case _, open := <-ch:
			if !open {
				return
			}
		default:
			t.Fatal("subscriber channel is still open after unsubscribe")
		}
	}
}

// growingDiscoverer makes a kind appear only on reconcile, after startup.
type growingDiscoverer struct {
	mu    sync.Mutex
	first []discovery.Resource
	rest  []discovery.Resource
	done  bool
}

func (d *growingDiscoverer) Discover(context.Context) ([]discovery.Resource, error) {
	d.mu.Lock()
	defer d.mu.Unlock()
	if d.done {
		return d.rest, nil
	}
	d.done = true
	return d.first, nil
}

// A kind registered after startup needs the change handler too.
func TestStoreReconcileRegisteredKindNotifies(t *testing.T) {
	configmaps := discovery.Resource{GVR: schema.GroupVersionResource{Version: "v1", Resource: "configmaps"}, Kind: "ConfigMap", Namespaced: true}
	disc := &growingDiscoverer{first: fixedResources, rest: append(slices.Clone(fixedResources), configmaps)}

	dynClient := dynamicfake.NewSimpleDynamicClient(scheme.Scheme, ns("alpha"))
	c := New(fake.NewSimpleClientset(), dynClient, nil, Options{Discoverer: disc})
	ctx, cancel := context.WithTimeout(context.Background(), 5*time.Second)
	t.Cleanup(cancel)
	if err := c.Start(ctx); err != nil {
		t.Fatalf("start: %v", err)
	}
	t.Cleanup(func() { c.Shutdown() })
	c.WaitSettled(ctx)

	c.reconcile(ctx)
	c.WaitSettled(ctx)

	ch, unsubscribe := c.Subscribe()
	defer unsubscribe()

	cmGVR := schema.GroupVersionResource{Version: "v1", Resource: "configmaps"}
	cm := uns("v1", "ConfigMap", "alpha", "cfg", "cm-cfg", nil)
	if _, err := dynClient.Resource(cmGVR).Namespace("alpha").Create(ctx, cm, metav1.CreateOptions{}); err != nil {
		t.Fatalf("create configmap: %v", err)
	}
	select {
	case <-ch:
	case <-time.After(signalWait):
		t.Fatal("a reconcile-registered kind's change did not wake the subscriber")
	}
}

// signalWait is long, so that a slow machine does not fail the tests.
const signalWait = 3 * time.Second

func drainSignal(ch <-chan struct{}) {
	select {
	case <-ch:
	default:
	}
}

func awaitSignal(ch <-chan struct{}) bool {
	select {
	case <-ch:
		return true
	case <-time.After(signalWait):
		return false
	}
}

func snapshotHasName(c *Cache, namespace, name string) bool {
	for _, obj := range c.SnapshotNamespace(namespace) {
		if u, ok := obj.(*unstructured.Unstructured); ok && u.GetName() == name {
			return true
		}
	}
	return false
}

// waitForSnapshotName polls, because a change signal can come from another informer.
func waitForSnapshotName(t *testing.T, c *Cache, namespace, name string) {
	t.Helper()
	deadline := time.Now().Add(signalWait)
	for time.Now().Before(deadline) {
		if snapshotHasName(c, namespace, name) {
			return
		}
		time.Sleep(5 * time.Millisecond)
	}
	t.Fatalf("object %q never appeared in the %q snapshot", name, namespace)
}

// Only the wired assertion proves that the informer is reused: a second handler's signal would coalesce.
func TestStoreCRDDeleteAndReinstall(t *testing.T) {
	configmaps := discovery.Resource{GVR: schema.GroupVersionResource{Version: "v1", Resource: "configmaps"}, Kind: "ConfigMap", Namespaced: true}
	disc := &growingDiscoverer{first: fixedResources, rest: append(slices.Clone(fixedResources), configmaps)}

	dynClient := dynamicfake.NewSimpleDynamicClient(scheme.Scheme, ns("alpha"))
	c := New(fake.NewSimpleClientset(), dynClient, nil, Options{Discoverer: disc})
	ctx, cancel := context.WithTimeout(context.Background(), 10*time.Second)
	t.Cleanup(cancel)
	if err := c.Start(ctx); err != nil {
		t.Fatalf("start: %v", err)
	}
	t.Cleanup(func() { c.Shutdown() })
	c.WaitSettled(ctx)

	c.reconcile(ctx)
	c.WaitSettled(ctx)
	ch, unsubscribe := c.Subscribe()
	defer unsubscribe()

	cm := uns("v1", "ConfigMap", "alpha", "cfg", "cm-cfg", nil)
	if _, err := dynClient.Resource(configmaps.GVR).Namespace("alpha").Create(ctx, cm, metav1.CreateOptions{}); err != nil {
		t.Fatalf("create configmap: %v", err)
	}
	waitForSnapshotName(t, c, "alpha", "cfg")

	drainSignal(ch)
	c.removeResourcesForCRD(crd("", "configmaps"))
	if !awaitSignal(ch) {
		t.Fatal("a CRD delete did not wake the subscriber (ghost nodes would linger)")
	}
	if snapshotHasName(c, "alpha", "cfg") {
		t.Error("a deleted CRD's object must vanish from the snapshot (else it lingers as a ghost node)")
	}
	c.mu.Lock()
	_, present := c.resources[configmaps.GVR]
	stillWired := c.wired[configmaps.GVR]
	c.mu.Unlock()
	if present {
		t.Error("configmaps should be gone from resources after its CRD delete")
	}
	if !stillWired {
		t.Error("wired must survive a CRD delete so a reinstall reuses the retained informer as-is")
	}

	// An unrelated CRD must not cause a rebuild.
	drainSignal(ch)
	c.removeResourcesForCRD(crd("other.io", "widgets"))
	if awaitSignal(ch) {
		t.Error("an unrelated CRD delete must not wake subscribers")
	}

	c.reconcile(ctx)
	c.WaitSettled(ctx)
	drainSignal(ch)
	cm2 := uns("v1", "ConfigMap", "alpha", "cfg2", "cm-cfg2", nil)
	if _, err := dynClient.Resource(configmaps.GVR).Namespace("alpha").Create(ctx, cm2, metav1.CreateOptions{}); err != nil {
		t.Fatalf("create configmap: %v", err)
	}
	if !awaitSignal(ch) {
		t.Fatal("a change after a CRD reinstall did not wake the subscriber")
	}
}

type discoverFunc func() []discovery.Resource

func (f discoverFunc) Discover(context.Context) ([]discovery.Resource, error) { return f(), nil }

// Discovery lists a new CRD's kind only some time after the API server marks the CRD Established,
// which is an update to a CRD kd has already seen.
func TestStoreWatchesKindOnceCRDIsEstablished(t *testing.T) {
	synctest.Test(t, func(t *testing.T) {
		crds := discovery.Resource{GVR: crdsGVR, Kind: "CustomResourceDefinition"}
		widgets := discovery.Resource{GVR: schema.GroupVersionResource{Group: "example.com", Version: "v1", Resource: "widgets"}, Kind: "Widget", Namespaced: true}
		var published atomic.Bool
		disc := discoverFunc(func() []discovery.Resource {
			if published.Load() {
				return []discovery.Resource{crds, widgets}
			}
			return []discovery.Resource{crds}
		})
		dyn := dynamicfake.NewSimpleDynamicClientWithCustomListKinds(runtime.NewScheme(),
			map[schema.GroupVersionResource]string{crdsGVR: "CustomResourceDefinitionList", widgets.GVR: "WidgetList"},
			uns("example.com/v1", "Widget", "alpha", "gear", "gear-uid", nil))
		c := New(fake.NewSimpleClientset(), dyn, nil, Options{Discoverer: disc})
		if err := c.Start(t.Context()); err != nil {
			t.Fatalf("start: %v", err)
		}
		defer c.Shutdown()
		time.Sleep(time.Minute)

		obj := crd("example.com", "widgets")
		if _, err := dyn.Resource(crdsGVR).Create(t.Context(), obj, metav1.CreateOptions{}); err != nil {
			t.Fatal(err)
		}
		time.Sleep(time.Minute)
		if snapshotHasName(c, "alpha", "gear") {
			t.Fatal("widgets were watched before discovery listed them")
		}

		established := obj.DeepCopy()
		established.SetResourceVersion("2")
		established.Object["status"] = map[string]any{
			"conditions": []any{map[string]any{"type": "Established", "status": "True"}},
		}
		if _, err := dyn.Resource(crdsGVR).Update(t.Context(), established, metav1.UpdateOptions{}); err != nil {
			t.Fatal(err)
		}
		time.AfterFunc(500*time.Millisecond, func() { published.Store(true) })
		time.Sleep(time.Minute)
		if !snapshotHasName(c, "alpha", "gear") {
			t.Error("the new kind's object is missing after its CRD became Established")
		}
	})
}

func TestStoreSkipKindsExcludesFromEager(t *testing.T) {
	dynClient := dynamicfake.NewSimpleDynamicClient(scheme.Scheme,
		ns("alpha"), deployment("alpha", "web"),
	)
	c := New(fake.NewSimpleClientset(), dynClient, nil,
		Options{Discoverer: discovery.Static(fixedResources), SkipKinds: []string{"deployments"}},
	)
	ctx, cancel := context.WithTimeout(context.Background(), 5*time.Second)
	t.Cleanup(cancel)
	if err := c.Start(ctx); err != nil {
		t.Fatalf("start: %v", err)
	}
	c.WaitSettled(ctx)
	objs := c.SnapshotNamespace("alpha")
	if got := kindCounts(objs)["Deployment"]; got != 0 {
		t.Errorf("Deployment in SkipKinds should not appear in snapshot, got %d", got)
	}
}

func TestDefaultSkipKindsHidesNoise(t *testing.T) {
	for _, k := range []string{"endpoints", "endpointslices", "ephemeralreports"} {
		if !slices.Contains(DefaultSkipKinds, k) {
			t.Errorf("%q must stay in DefaultSkipKinds", k)
		}
	}
}

func TestResolveKindCollision(t *testing.T) {
	c := New(fake.NewSimpleClientset(), dynamicfake.NewSimpleDynamicClient(scheme.Scheme), nil, Options{Discoverer: discovery.Static(nil)})
	for _, gvr := range []schema.GroupVersionResource{
		{Group: "evil.example.com", Version: "v1", Resource: "pods"},
		{Group: "", Version: "v1", Resource: "pods"},
	} {
		c.resources[gvr] = Resource{GVR: gvr, Kind: "Pod", Namespaced: true}
	}
	if _, err := c.ResolveKind("Pod"); err != ErrAmbiguousKind {
		t.Fatalf("expected ambiguous kind, got %v", err)
	}
	for _, group := range []string{"", "evil.example.com"} {
		gvr, err := c.ResolveKind("Pod." + group)
		if err != nil || gvr.Group != group || gvr.Resource != "pods" {
			t.Fatalf("group %q: %v %v", group, gvr, err)
		}
	}
}

func TestStoreKindShortNames(t *testing.T) {
	c := New(fake.NewSimpleClientset(), dynamicfake.NewSimpleDynamicClient(scheme.Scheme), nil, Options{Discoverer: discovery.Static(nil)})
	c.resources[schema.GroupVersionResource{Group: "", Version: "v1", Resource: "configmaps"}] =
		Resource{GVR: schema.GroupVersionResource{Group: "", Version: "v1", Resource: "configmaps"}, Kind: "ConfigMap", ShortNames: []string{"cm"}}
	c.resources[schema.GroupVersionResource{Group: "", Version: "v1", Resource: "secrets"}] =
		Resource{GVR: schema.GroupVersionResource{Group: "", Version: "v1", Resource: "secrets"}, Kind: "Secret"}
	c.resources[schema.GroupVersionResource{Group: "evil.example.com", Version: "v1", Resource: "configmaps"}] =
		Resource{GVR: schema.GroupVersionResource{Group: "evil.example.com", Version: "v1", Resource: "configmaps"}, Kind: "ConfigMap", ShortNames: []string{"evilcm"}}

	for i := 0; i < 50; i++ {
		got := c.KindShortNames()
		if got["ConfigMap"] != "cm" {
			t.Fatalf("iter %d: ConfigMap short = %q, want %q", i, got["ConfigMap"], "cm")
		}
		if _, ok := got["Secret"]; ok {
			t.Fatalf("iter %d: Secret should be omitted (no API short name), got %q", i, got["Secret"])
		}
	}
}

func TestStoreRemovesResourcesOnCRDDelete(t *testing.T) {
	c := startTestStore(t)
	hasResource := func(gvr schema.GroupVersionResource) bool {
		c.mu.Lock()
		defer c.mu.Unlock()
		_, ok := c.resources[gvr]
		return ok
	}
	// The indexers keep the last known objects after the CRD is gone.
	widgets := schema.GroupVersionResource{Group: "example.com", Version: "v1", Resource: "widgets"}
	gadgets := schema.GroupVersionResource{Group: "example.com", Version: "v2", Resource: "gadgets"}
	c.mu.Lock()
	c.resources[widgets] = Resource{GVR: widgets, Kind: "Widget", Namespaced: true}
	c.resources[gadgets] = Resource{GVR: gadgets, Kind: "Gadget", Namespaced: true}
	c.failedAt[widgets] = time.Now()
	c.mu.Unlock()

	c.removeResourcesForCRD(crd("other.com", "things"))
	if !hasResource(widgets) || !hasResource(gadgets) {
		t.Fatalf("unrelated CRD delete evicted a live resource")
	}

	c.removeResourcesForCRD(crd("example.com", "widgets"))
	if hasResource(widgets) {
		t.Errorf("widgets GVR still present after its CRD was deleted")
	}
	if !hasResource(gadgets) {
		t.Errorf("deleting the widgets CRD also evicted gadgets")
	}
	c.mu.Lock()
	_, stillThrottled := c.failedAt[widgets]
	c.mu.Unlock()
	if stillThrottled {
		t.Errorf("stale failedAt entry left for removed GVR")
	}

	// The informer sends a tombstone when its watch missed the deletion.
	c.removeResourcesForCRD(cache.DeletedFinalStateUnknown{Key: "gadgets.example.com", Obj: crd("example.com", "gadgets")})
	if hasResource(gadgets) {
		t.Errorf("gadgets GVR still present after a tombstoned CRD delete")
	}
}

func kindCounts(objs []runtime.Object) map[string]int {
	out := map[string]int{}
	for _, o := range objs {
		u, ok := o.(*unstructured.Unstructured)
		if !ok {
			continue
		}
		out[u.GetKind()]++
	}
	return out
}

func TestRecordWatchErr(t *testing.T) {
	gvr := schema.GroupVersionResource{Group: "apps", Version: "v1", Resource: "deployments"}
	c := &Cache{failedAt: map[schema.GroupVersionResource]time.Time{}}

	c.recordWatchErr(gvr, nil)
	if _, ok := c.failedAt[gvr]; ok {
		t.Error("nil error must not be recorded")
	}
	c.recordWatchErr(gvr, context.Canceled)
	if _, ok := c.failedAt[gvr]; ok {
		t.Error("context.Canceled (shutdown) must not be recorded")
	}

	c.recordWatchErr(gvr, errors.New("connection refused"))
	first, ok := c.failedAt[gvr]
	if !ok {
		t.Fatal("a real watch error must be recorded")
	}
	c.recordWatchErr(gvr, errors.New("connection refused again"))
	if c.failedAt[gvr] != first {
		t.Error("a second error within the hour must be throttled (timestamp unchanged)")
	}
	stale := time.Now().Add(-2 * time.Hour)
	c.failedAt[gvr] = stale
	c.recordWatchErr(gvr, errors.New("connection refused once more"))
	if !c.failedAt[gvr].After(stale) {
		t.Error("an error after the throttle window must re-record")
	}
}

func TestPreferredVersionReplacement(t *testing.T) {
	c := New(fake.NewSimpleClientset(), dynamicfake.NewSimpleDynamicClient(scheme.Scheme), nil, Options{})
	r := discovery.Resource{GVR: schema.GroupVersionResource{Group: "team.example", Version: "v1", Resource: "widgets"}, Kind: "Widget"}
	c.registerEager([]discovery.Resource{r})
	r.GVR.Version = "v2"
	c.registerEager([]discovery.Resource{r})
	for _, key := range []string{"Widget", "Widget.team.example"} {
		gvr, err := c.ResolveKind(key)
		if err != nil || gvr != r.GVR {
			t.Fatalf("%s: %v %v, want latest preferred version", key, gvr, err)
		}
	}
}
