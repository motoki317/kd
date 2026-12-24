package store

import (
	"context"
	"errors"
	"slices"
	"sync"
	"sync/atomic"
	"testing"
	"testing/synctest"
	"time"

	metav1 "k8s.io/apimachinery/pkg/apis/meta/v1"
	"k8s.io/apimachinery/pkg/apis/meta/v1/unstructured"
	"k8s.io/apimachinery/pkg/runtime"
	"k8s.io/apimachinery/pkg/runtime/schema"
	"k8s.io/client-go/dynamic"
	dynamicfake "k8s.io/client-go/dynamic/fake"
	"k8s.io/client-go/kubernetes/fake"
	"k8s.io/client-go/kubernetes/scheme"
	"k8s.io/client-go/tools/cache"

	"github.com/motoki317/kd/internal/kube"
	"github.com/motoki317/kd/internal/kube/discovery"
)

// fixedResources is the closed set of GVRs the store tests pretend the cluster exposes —
// just enough to exercise namespace listing, namespace snapshots, ride-along, and change
// notifications without dragging in the live discovery API.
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

// uns builds a *unstructured.Unstructured with the given GVK + metadata + extra fields, so
// tests don't have to spell out the boilerplate map structure.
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

// crd builds a minimal unstructured CustomResourceDefinition carrying the spec.group and
// spec.names.plural that removeResourcesForCRD reads to find the GVR(s) to evict.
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

// startTestStore wires up a Cache against a fake dynamic client + a static discoverer that
// reports only fixedResources, then waits for the initial sync.
func startTestStore(t *testing.T, objs ...runtime.Object) *Cache {
	t.Helper()
	// Use the cluster scheme so the dynamic fake knows how to list/watch each GVR.
	dynClient := dynamicfake.NewSimpleDynamicClient(scheme.Scheme, objs...)
	c := New(fake.NewSimpleClientset(), dynClient, nil, Options{Discoverer: discovery.Static(fixedResources)})
	ctx, cancel := context.WithTimeout(context.Background(), 5*time.Second)
	t.Cleanup(cancel)
	if err := c.Start(ctx); err != nil {
		t.Fatalf("start store: %v", err)
	}
	// Start no longer blocks on the initial sync (it returns once watches are running), so wait
	// here for a deterministic, fully-populated cache before the test snapshots it.
	c.WaitForCacheSync(ctx)
	// Deterministically tear the informers down at test end (factory.Shutdown waits for the
	// goroutines) instead of leaving them to the context cancel; keeps goroutines from piling up
	// across the package's tests. Runs before cancel (LIFO) and is idempotent, so both are safe.
	t.Cleanup(func() { c.Shutdown() })
	return c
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
	// A Node does NOT ride along into a per-namespace snapshot, even when a Pod references it
	// via spec.nodeName: the pod↔node story lives in the cluster-wide Nodes (capacity) view, and
	// no relationship category draws the scheduledOn edge — so a rode-along Node only ever showed
	// up as a permanently-orphaned card in the namespace graph. The Pod itself still appears.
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

func TestStoreSnapshotCluster(t *testing.T) {
	c := startTestStore(t,
		ns("alpha"),
		node("node-1"),
		pod("alpha", "web-1", "node-1"),
	)
	clusterObjs := c.SnapshotCluster()
	kinds := kindCounts(clusterObjs)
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

// SnapshotNodesAndPods is the ONE snapshot that crosses the per-namespace ride-along boundary: the
// capacity view is cluster-wide (a node hosts pods from every namespace), so it returns EVERY Node
// and EVERY Pod across all namespaces — and nothing else (no Deployments/Namespaces padding it).
func TestStoreSnapshotNodesAndPods(t *testing.T) {
	c := startTestStore(t,
		ns("alpha"), ns("beta"),
		node("node-1"), node("node-2"),
		deployment("alpha", "web"), // must NOT appear — not a Node or Pod
		pod("alpha", "web-1", "node-1"),
		pod("beta", "other-1", "node-2"), // a different namespace's pod is still included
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
	// SnapshotNamespace(kube.ClusterScope) is the same as SnapshotCluster — API handlers use
	// the sentinel namespace name to route into the cluster scope.
	c := startTestStore(t, ns("alpha"), node("node-1"))
	if len(c.SnapshotNamespace(kube.ClusterScope)) == 0 {
		t.Error("SnapshotNamespace(kube.ClusterScope) returned empty; want cluster-scoped objects")
	}
}

// hasObject reports whether the snapshot contains an object of the given kind+name.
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
	// A namespaced RoleBinding whose roleRef targets a cluster-scoped ClusterRole pulls that
	// ClusterRole into the namespace snapshot, so the RBAC view's binds edge has a node to land on.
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
	// A cluster-scoped ClusterRoleBinding that grants a ClusterRole to a ServiceAccount in this
	// namespace rides along (resolved in reverse — the binding names the SA), and so does the
	// ClusterRole it binds (the second hop), completing the SA → CRB → ClusterRole chain.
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
	// Negative cases: cluster-scoped RBAC objects that are NOT associated with the namespace must
	// not leak into it. A ClusterRoleBinding for a DIFFERENT namespace's SA, and a ClusterRole no
	// namespaced binding references, both stay out.
	c := startTestStore(t,
		ns("alpha"), ns("beta"),
		serviceAccount("alpha", "deployer"),
		serviceAccount("beta", "other"),
		clusterRole("admin"),  // bound only to beta's SA
		clusterRole("unused"), // referenced by nothing
		clusterRoleBinding("other-admin", "admin", saSubject("beta", "other")),
		// A namespaced RoleBinding bound to a same-namespace Role must not drag in any ClusterRole.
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

	// Creating a pod via the dynamic client should fan a change signal out.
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

// growingDiscoverer returns `first` on the initial Discover and `rest` on every later call, so a
// test can register a kind through the CRD-reconcile path (which re-runs Discover) instead of eager
// startup.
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

// TestStoreReconcileRegisteredKindNotifies pins the invariant that an informer added AFTER startup
// (the CRD-reconcile path) wakes SSE subscribers on change, exactly like an eager one — so the notify
// handler belongs in registerLocked, the single registration point both paths share, not only in
// Start's initial loop. Before that fix a runtime-installed CRD's object changes triggered a rebuild
// only incidentally, when some other watched kind happened to churn.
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
	c.WaitForCacheSync(ctx)

	// Reconcile re-discovers (now including configmaps) and registers + starts its informer via
	// registerLocked — the second registration path that must also wire the notify handler.
	c.reconcile(ctx)
	c.WaitForCacheSync(ctx)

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

// signalWait is the window a test allows for a coalesced change signal to arrive (or to confirm none
// does). Generous against a fake client so timing is never the flake; kept in one place so every
// notify assertion uses the same budget.
const signalWait = 3 * time.Second

// drainSignal clears any pending coalesced signal so a following receive tests a fresh one.
func drainSignal(ch <-chan struct{}) {
	select {
	case <-ch:
	default:
	}
}

// awaitSignal reports whether a change signal arrives within signalWait.
func awaitSignal(ch <-chan struct{}) bool {
	select {
	case <-ch:
		return true
	case <-time.After(signalWait):
		return false
	}
}

// snapshotHasName reports whether the namespace snapshot currently contains an object of the given
// name — the observable "does this custom resource surface as a node" contract, used to prove ghost
// removal (and its inverse).
func snapshotHasName(c *Cache, namespace, name string) bool {
	for _, obj := range c.SnapshotNamespace(namespace) {
		if u, ok := obj.(*unstructured.Unstructured); ok && u.GetName() == name {
			return true
		}
	}
	return false
}

// waitForSnapshotName blocks until the named object appears in the namespace snapshot, failing after
// signalWait. An informer delivers a create asynchronously, so a fresh object is only eventually
// snapshot-visible — polling the observable is more robust than treating one change signal as "this
// object is now queryable" (a slow background informer sync can satisfy the signal first).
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

// TestStoreCRDDeleteAndReinstall exercises the CRD delete/reinstall lifecycle around the notify handler.
// Deleting a CRD wakes subscribers and drops its custom resources from the snapshot (ghost removal); the
// informer is retained (the `wired` flag survives) so reinstalling the same GVR reuses it rather than
// re-registering, with the change feed still live afterward. The retained-informer reuse is pinned by the
// `wired` assertion, NOT the post-reinstall signal: a double-wire would still coalesce to one signal, so
// that path can't observe it.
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
	c.WaitForCacheSync(ctx)

	// Register configmaps through the reconcile path, then subscribe.
	c.reconcile(ctx)
	c.WaitForCacheSync(ctx)
	ch, unsubscribe := c.Subscribe()
	defer unsubscribe()

	// A custom resource of the freshly-registered kind surfaces in the namespace snapshot as a node.
	cm := uns("v1", "ConfigMap", "alpha", "cfg", "cm-cfg", nil)
	if _, err := dynClient.Resource(configmaps.GVR).Namespace("alpha").Create(ctx, cm, metav1.CreateOptions{}); err != nil {
		t.Fatalf("create configmap: %v", err)
	}
	waitForSnapshotName(t, c, "alpha", "cfg")

	// Deleting the CRD backing configmaps must wake the subscriber AND drop the object from the snapshot
	// (ghost removal), while leaving the informer wired so the reinstall reuses it rather than re-wiring.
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

	// An unrelated CRD delete matches nothing registered, so its `removed` guard must keep it from waking
	// subscribers — an over-eager notify would fire a needless SSE rebuild on every irrelevant CRD churn.
	drainSignal(ch)
	c.removeResourcesForCRD(crd("other.io", "widgets"))
	if awaitSignal(ch) {
		t.Error("an unrelated CRD delete must not wake subscribers")
	}

	// Reinstall: reconcile re-registers configmaps against the SAME retained informer (the wired guard
	// skips re-wiring). A subsequent change must still fire through the handler.
	c.reconcile(ctx)
	c.WaitForCacheSync(ctx)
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
	// Resources whose name appears in SkipKinds (on top of DefaultSkipKinds) do not get
	// an informer at startup, so their objects are absent from snapshots.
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
	objs := c.SnapshotNamespace("alpha")
	if got := kindCounts(objs)["Deployment"]; got != 0 {
		t.Errorf("Deployment in SkipKinds should not appear in snapshot, got %d", got)
	}
}

// Both forms of Service backing data are skipped by default: kd derives endpoint readiness from
// Service selectors (serviceEdges), so the per-Service Endpoints object — and its modern
// EndpointSlice equivalent — only adds edgeless orphan cards that duplicate the Service. This pins
// the decision so neither silently rejoins the eager set (re-cluttering every namespace view).
func TestDefaultSkipKindsHidesServiceBackingData(t *testing.T) {
	for _, k := range []string{"endpoints", "endpointslices"} {
		if !slices.Contains(DefaultSkipKinds, k) {
			t.Errorf("%q must stay in DefaultSkipKinds (readiness comes from Service selectors)", k)
		}
	}
}

// Kyverno's EphemeralReport objects are created/updated at admission-request volume (one per
// evaluated resource, constantly churned) and carry no topology — eager-watching them dominates
// memory and event traffic like events/leases already do. Pin the default skip so it can't silently
// rejoin the eager set.
func TestDefaultSkipKindsHidesKyvernoEphemeralReports(t *testing.T) {
	if !slices.Contains(DefaultSkipKinds, "ephemeralreports") {
		t.Error(`"ephemeralreports" must stay in DefaultSkipKinds (high-churn Kyverno admission reports)`)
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

// TestStoreKindShortNames checks the client-facing kind→short-name map: kinds with API short
// names appear (first short wins), kinds without are omitted, and a Kind collision resolves to
// the lexicographically smallest group. Populated directly for the same reason
// as the determinism test — the property is independent of informer wiring.
func TestStoreKindShortNames(t *testing.T) {
	c := New(fake.NewSimpleClientset(), dynamicfake.NewSimpleDynamicClient(scheme.Scheme), nil, Options{Discoverer: discovery.Static(nil)})
	c.resources[schema.GroupVersionResource{Group: "", Version: "v1", Resource: "configmaps"}] =
		Resource{GVR: schema.GroupVersionResource{Group: "", Version: "v1", Resource: "configmaps"}, Kind: "ConfigMap", ShortNames: []string{"cm"}}
	c.resources[schema.GroupVersionResource{Group: "", Version: "v1", Resource: "secrets"}] =
		Resource{GVR: schema.GroupVersionResource{Group: "", Version: "v1", Resource: "secrets"}, Kind: "Secret"} // no short name
	// Collision: a foreign group also claims "ConfigMap" with a different short name. The core
	// group ("") sorts first and must win deterministically.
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
	// Simulate two CRD-backed resources the store discovered and is caching. Their indexers
	// would keep serving last-known objects after the CRD is gone (the failing re-List never
	// clears them), which is the ghost-node bug removeResourcesForCRD addresses.
	widgets := schema.GroupVersionResource{Group: "example.com", Version: "v1", Resource: "widgets"}
	gadgets := schema.GroupVersionResource{Group: "example.com", Version: "v2", Resource: "gadgets"}
	c.mu.Lock()
	c.resources[widgets] = Resource{GVR: widgets, Kind: "Widget", Namespaced: true}
	c.resources[gadgets] = Resource{GVR: gadgets, Kind: "Gadget", Namespaced: true}
	c.failedAt[widgets] = time.Now()
	c.mu.Unlock()

	// An unrelated CRD delete must not evict a live resource.
	c.removeResourcesForCRD(crd("other.com", "things"))
	if !hasResource(widgets) || !hasResource(gadgets) {
		t.Fatalf("unrelated CRD delete evicted a live resource")
	}

	// Deleting the widgets CRD removes only widgets (matched by group+plural, version ignored)
	// and clears its watch-error throttle; gadgets is untouched.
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

	// A tombstone (delivered when the watch missed the live delete) must be unwrapped, not ignored.
	c.removeResourcesForCRD(cache.DeletedFinalStateUnknown{Key: "gadgets.example.com", Obj: crd("example.com", "gadgets")})
	if hasResource(gadgets) {
		t.Errorf("gadgets GVR still present after a tombstoned CRD delete")
	}
}

// kindCounts tallies kinds across a snapshot, so assertions stay terse.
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

// recordWatchErr throttles watch-error WARNs to at most one per GVR per hour, and ignores the
// non-failures (nil, and context.Canceled from a normal shutdown) so a clean teardown stays quiet.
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
	// A second failure within the hour is throttled — the recorded time does not advance.
	c.recordWatchErr(gvr, errors.New("connection refused again"))
	if c.failedAt[gvr] != first {
		t.Error("a second error within the hour must be throttled (timestamp unchanged)")
	}
	// Once the prior failure is older than the window, the next error re-records (re-WARNs).
	stale := time.Now().Add(-2 * time.Hour)
	c.failedAt[gvr] = stale
	c.recordWatchErr(gvr, errors.New("connection refused once more"))
	if !c.failedAt[gvr].After(stale) {
		t.Error("an error after the throttle window must re-record")
	}
}

var _ dynamic.Interface = (dynamic.Interface)(nil) // keep dynamic import used even if test names change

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
