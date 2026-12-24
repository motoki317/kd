// Package store caches the cluster's state in dynamic informers and returns snapshots of it for the graph
// builder. All viewers share one cache, so callers must authorize what they return.
package store

import (
	"context"
	"errors"
	"fmt"
	"log/slog"
	"slices"
	"strings"
	"sync"
	"sync/atomic"
	"time"

	apierrors "k8s.io/apimachinery/pkg/api/errors"
	metav1 "k8s.io/apimachinery/pkg/apis/meta/v1"
	"k8s.io/apimachinery/pkg/apis/meta/v1/unstructured"
	"k8s.io/apimachinery/pkg/runtime/schema"
	clientdiscovery "k8s.io/client-go/discovery"
	"k8s.io/client-go/dynamic"
	"k8s.io/client-go/dynamic/dynamicinformer"
	"k8s.io/client-go/kubernetes"
	"k8s.io/client-go/tools/cache"
	metricsversioned "k8s.io/metrics/pkg/client/clientset/versioned"

	"github.com/motoki317/kd/internal/kube"
	"github.com/motoki317/kd/internal/kube/discovery"
)

// uidIndex finds an owner without a scan of every cluster-scoped object.
const uidIndex = "uid"

func uidIndexFunc(obj any) ([]string, error) {
	u, ok := obj.(*unstructured.Unstructured)
	if !ok {
		return nil, nil
	}
	uid := u.GetUID()
	if uid == "" {
		return nil, nil
	}
	return []string{string(uid)}, nil
}

// DefaultSkipKinds cost much memory or have no edges in the graph. --eager-kinds restores them.
var DefaultSkipKinds = []string{
	"events",              // the API reads them live
	"leases",              // leader-election churn
	"endpoints",           // duplicate their Service as a card without edges
	"endpointslices",      // as endpoints, and numerous
	"controllerrevisions", // rollout history
	"ephemeralreports",    // Kyverno writes them at the rate of admission requests

	// The OpenAPI schemas can make this LIST larger than 10 MB, which would delay startup. startCRDWatcher
	// reads it after the initial sync instead.
	"customresourcedefinitions",

	// These have no edges in the graph, so each object would be an isolated card.
	"podtemplates",
	"limitranges",
	"ipaddresses",
	"servicecidrs",
	"deviceclasses",
	"resourceslices",
	"resourceclaims",
	"resourceclaimtemplates",
}

var (
	namespacesGVR = schema.GroupVersionResource{Group: "", Version: "v1", Resource: "namespaces"}
	crdsGVR       = schema.GroupVersionResource{Group: "apiextensions.k8s.io", Version: "v1", Resource: "customresourcedefinitions"}
	podsGVR       = schema.GroupVersionResource{Group: "", Version: "v1", Resource: "pods"}
	nodesGVR      = schema.GroupVersionResource{Group: "", Version: "v1", Resource: "nodes"}
)

type Options struct {
	// SkipKinds lists resource names ("pods"), not kinds, to skip on top of DefaultSkipKinds.
	SkipKinds []string
	// EagerKinds overrides both SkipKinds and DefaultSkipKinds.
	EagerKinds []string
	// Discoverer defaults to the client's own discovery.
	Discoverer discovery.Discoverer
}

type Cache struct {
	client    kubernetes.Interface
	dynClient dynamic.Interface
	metrics   metricsversioned.Interface // may be nil
	disc      discovery.Discoverer
	factory   dynamicinformer.DynamicSharedInformerFactory
	opts      Options

	// stopCh ends every informer, including those that a CRD adds later.
	stopCh   chan struct{}
	stopOnce sync.Once

	// crdDiscovered tells a cluster without the CRD API from one whose CRD informer was skipped.
	crdDiscovered bool

	mu        sync.Mutex
	resources map[schema.GroupVersionResource]Resource
	failedAt  map[schema.GroupVersionResource]time.Time // last logged watch error; WaitSettled does not wait for these kinds
	// wired survives the deletion of a CRD: the factory keeps the informer running, and a reinstall reuses
	// it. Wiring it again would add a second handler.
	wired map[schema.GroupVersionResource]bool

	// These coalesce bursts of CRD changes into one running and one pending reconcile.
	reconcileMu      sync.Mutex
	reconcileRunning bool
	reconcilePending bool

	apiDown atomic.Bool

	subs    map[int]chan struct{}
	nextSub int
}

type Resource struct {
	GVR        schema.GroupVersionResource
	Kind       string
	Namespaced bool
	ShortNames []string
	Informer   cache.SharedIndexInformer
}

func New(client kubernetes.Interface, dynClient dynamic.Interface, metrics metricsversioned.Interface, opts Options) *Cache {
	disc := opts.Discoverer
	if disc == nil {
		disc = discovery.FromClient(client.Discovery())
	}
	return &Cache{
		client:    client,
		dynClient: dynClient,
		metrics:   metrics,
		disc:      disc,
		factory:   dynamicinformer.NewDynamicSharedInformerFactory(dynClient, 0),
		opts:      opts,
		stopCh:    make(chan struct{}),
		resources: map[schema.GroupVersionResource]Resource{},
		failedAt:  map[schema.GroupVersionResource]time.Time{},
		wired:     map[schema.GroupVersionResource]bool{},
	}
}

// Start does not wait for the initial sync, which one slow aggregated API can delay by 30 seconds. A
// caller that must not serve a partial snapshot waits with WaitSettled.
func (c *Cache) Start(ctx context.Context) error {
	resources, err := c.disc.Discover(ctx)
	if err != nil {
		return fmt.Errorf("store: discover: %w", err)
	}
	c.registerEager(resources)

	// A failed discovery must not leave this goroutine blocked on the registry's process-lifetime context.
	go func() {
		<-ctx.Done()
		c.stop()
	}()

	c.factory.Start(c.stopCh)
	go c.probeAPI(5 * time.Second)

	// The CRD watcher must wait: during the sync, each existing CRD would trigger a reconcile.
	go func() {
		c.waitForSync(ctx)
		c.startCRDWatcher(ctx)
	}()

	return nil
}

// probeAPI exists because informers retry a lost watch silently and keep the old objects.
func (c *Cache) probeAPI(interval time.Duration) {
	server := clientdiscovery.ToServerVersionInterfaceWithContext(c.client.Discovery())
	ticker := time.NewTicker(interval)
	defer ticker.Stop()
	failures := 0
	for {
		select {
		case <-c.stopCh:
			return
		case <-ticker.C:
		}
		ctx, cancel := context.WithTimeout(context.Background(), interval)
		_, err := server.ServerVersionWithContext(ctx)
		cancel()
		if err == nil || apierrors.IsForbidden(err) {
			failures = 0
		} else {
			failures++
		}
		// One failure can be a restart of one of several API servers.
		down := failures >= 2
		if c.apiDown.Swap(down) == down {
			continue
		}
		if down {
			slog.Warn("store: the cluster API does not answer", "err", err)
		} else {
			slog.Info("store: the cluster API answers again")
		}
	}
}

// APIDown reports that snapshots can be out of date.
func (c *Cache) APIDown() bool { return c.apiDown.Load() }

func (c *Cache) registerEager(resources []discovery.Resource) {
	skip := c.skipSet()
	c.mu.Lock()
	defer c.mu.Unlock()
	// Partial discovery can omit healthy groups, so retire a GVR only when discovery names its replacement.
	preferred := make(map[schema.GroupResource]schema.GroupVersionResource, len(resources))
	for _, r := range resources {
		preferred[r.GVR.GroupResource()] = r.GVR
	}
	for gvr := range c.resources {
		if next, ok := preferred[gvr.GroupResource()]; ok && next != gvr {
			delete(c.resources, gvr)
			delete(c.failedAt, gvr)
		}
	}
	for _, r := range resources {
		if r.GVR == crdsGVR {
			c.crdDiscovered = true // even if it is skipped below
		}
		if skip[r.GVR.Resource] {
			continue
		}
		if _, already := c.resources[r.GVR]; already {
			continue
		}
		c.registerLocked(r)
	}
}

func (c *Cache) registerLocked(r discovery.Resource) {
	inf := c.factory.ForResource(r.GVR).Informer()
	if !c.wired[r.GVR] {
		// Configure the informer before it starts, because SetTransform fails afterwards.
		c.wireInformerBase(inf, r.GVR)
		if err := inf.AddIndexers(cache.Indexers{uidIndex: uidIndexFunc}); err != nil {
			slog.Warn("store: add UID indexer failed", "gvr", r.GVR.String(), "err", err)
		}
		// The initial burst of adds is harmless, because notify coalesces it.
		if _, err := inf.AddEventHandler(cache.ResourceEventHandlerFuncs{
			AddFunc:    func(any) { c.notify() },
			UpdateFunc: func(any, any) { c.notify() },
			DeleteFunc: func(any) { c.notify() },
		}); err != nil {
			slog.Warn("store: add event handler failed", "gvr", r.GVR.String(), "err", err)
		}
		// The calls above fail only on a started or stopped informer, and this one is new.
		c.wired[r.GVR] = true
	}
	c.resources[r.GVR] = Resource{GVR: r.GVR, Kind: r.Kind, Namespaced: r.Namespaced, ShortNames: r.ShortNames, Informer: inf}
}

// wireInformerBase also serves the CRD informer, which needs no UID index or change handler.
func (c *Cache) wireInformerBase(inf cache.SharedIndexInformer, gvr schema.GroupVersionResource) {
	if err := inf.SetTransform(stripForCache); err != nil {
		slog.Warn("store: set transform failed", "gvr", gvr.String(), "err", err)
	}
	_ = inf.SetWatchErrorHandler(func(_ *cache.Reflector, err error) {
		c.recordWatchErr(gvr, err)
	})
}

// waitForSync has a deadline, because a kind that kd may not list never syncs.
func (c *Cache) waitForSync(ctx context.Context) {
	deadline, cancel := context.WithTimeout(ctx, 30*time.Second)
	defer cancel()
	synced := c.factory.WaitForCacheSync(deadline.Done())
	// Startup does not wait for the sync, so only this log shows which kinds are missing.
	var unsynced []string
	for gvr, ok := range synced {
		if !ok {
			unsynced = append(unsynced, gvr.String())
		}
	}
	if len(unsynced) > 0 {
		slices.Sort(unsynced)
		slog.Warn("store: some resources did not sync before the deadline", "count", len(unsynced), "gvrs", unsynced)
	}
}

// WaitSettled waits until every kind has finished or failed its first LIST. A kind that kd may not list
// never syncs, so waiting for it would only delay viewers.
func (c *Cache) WaitSettled(ctx context.Context) bool {
	var settled []cache.InformerSynced
	for _, r := range c.listResources() {
		settled = append(settled, c.settled(r))
	}
	return cache.WaitForCacheSync(ctx.Done(), settled...)
}

func (c *Cache) settled(r Resource) cache.InformerSynced {
	return func() bool {
		if r.Informer.HasSynced() {
			return true
		}
		c.mu.Lock()
		defer c.mu.Unlock()
		_, failed := c.failedAt[r.GVR]
		return failed
	}
}

func (c *Cache) skipSet() map[string]bool {
	skip := make(map[string]bool, len(DefaultSkipKinds)+len(c.opts.SkipKinds))
	for _, k := range DefaultSkipKinds {
		skip[k] = true
	}
	for _, k := range c.opts.SkipKinds {
		skip[k] = true
	}
	for _, k := range c.opts.EagerKinds {
		delete(skip, k)
	}
	return skip
}

// recordWatchErr logs one warning per kind and hour, because a denied kind fails forever.
func (c *Cache) recordWatchErr(gvr schema.GroupVersionResource, err error) {
	if err == nil || errors.Is(err, context.Canceled) {
		return
	}
	c.mu.Lock()
	last := c.failedAt[gvr]
	if time.Since(last) < time.Hour {
		c.mu.Unlock()
		return
	}
	c.failedAt[gvr] = time.Now()
	c.mu.Unlock()
	slog.Warn("store: watch error", "gvr", gvr.String(), "err", err)
}

// Evict only on an explicit CRD deletion: discovery can omit healthy kinds during a partial outage.
// The dynamic factory cannot stop an individual informer, so the deleted kind's watch retries.
func (c *Cache) startCRDWatcher(ctx context.Context) {
	c.mu.Lock()
	r, ok := c.resources[crdsGVR]
	c.mu.Unlock()

	var crdInf cache.SharedIndexInformer
	if ok {
		crdInf = r.Informer
	} else if c.crdDiscovered {
		inf := c.factory.ForResource(crdsGVR).Informer()
		// Not in c.resources, so CRDs stay out of the snapshots.
		c.wireInformerBase(inf, crdsGVR)
		c.factory.Start(c.stopCh)
		// A new handler receives every cached CRD as an Add. After the first LIST, these coalesce into one
		// reconcile, which also finds CRDs installed since startup.
		deadline, cancel := context.WithTimeout(ctx, 30*time.Second)
		defer cancel()
		cache.WaitForCacheSync(deadline.Done(), inf.HasSynced)
		crdInf = inf
	} else {
		return // the cluster has no CRD API
	}

	_, _ = crdInf.AddEventHandler(cache.ResourceEventHandlerFuncs{
		AddFunc: func(any) { c.triggerReconcile(ctx) },
		// Discovery omits a CRD until it is Established and follows its served versions, and both
		// arrive as updates.
		UpdateFunc: func(old, updated any) {
			// After a lost watch, the new list replays unchanged objects as updates.
			if resourceVersion(old) != resourceVersion(updated) {
				c.triggerReconcile(ctx)
			}
		},
		DeleteFunc: func(obj any) { c.removeResourcesForCRD(obj) },
	})
}

func resourceVersion(obj any) string {
	if m, ok := obj.(metav1.Object); ok {
		return m.GetResourceVersion()
	}
	return ""
}

// removeResourcesForCRD stops snapshots from returning the custom resources of a deleted CRD, because the
// failing watch never clears them from the indexer.
func (c *Cache) removeResourcesForCRD(obj any) {
	if tomb, ok := obj.(cache.DeletedFinalStateUnknown); ok {
		obj = tomb.Obj
	}
	u, ok := obj.(*unstructured.Unstructured)
	if !ok {
		return
	}
	group, _, _ := unstructured.NestedString(u.Object, "spec", "group")
	plural, _, _ := unstructured.NestedString(u.Object, "spec", "names", "plural")
	if plural == "" {
		return
	}
	c.mu.Lock()
	var removed bool
	for gvr := range c.resources {
		if gvr.Group == group && gvr.Resource == plural {
			delete(c.resources, gvr)
			delete(c.failedAt, gvr)
			removed = true
		}
	}
	c.mu.Unlock()
	// The deleted kind's watch only fails from now on, so nothing else would wake the subscribers.
	if removed {
		c.notify()
	}
}

func (c *Cache) triggerReconcile(ctx context.Context) {
	c.reconcileMu.Lock()
	if c.reconcileRunning {
		c.reconcilePending = true
		c.reconcileMu.Unlock()
		return
	}
	c.reconcileRunning = true
	c.reconcileMu.Unlock()
	go c.reconcileLoop(ctx)
}

// reconcileDelay batches CRD bursts and gives the API server time to publish a new kind in discovery.
const reconcileDelay = time.Second

func (c *Cache) reconcileLoop(ctx context.Context) {
	for {
		select {
		case <-c.stopCh:
			return
		case <-time.After(reconcileDelay):
		}
		c.reconcile(ctx)
		c.reconcileMu.Lock()
		if !c.reconcilePending {
			c.reconcileRunning = false
			c.reconcileMu.Unlock()
			return
		}
		c.reconcilePending = false
		c.reconcileMu.Unlock()
	}
}

func (c *Cache) reconcile(ctx context.Context) {
	discCtx, cancel := context.WithTimeout(ctx, 15*time.Second)
	defer cancel()
	resources, err := c.disc.Discover(discCtx)
	if err != nil {
		slog.Warn("store: CRD reconcile discovery failed", "err", err)
		return
	}
	c.registerEager(resources)
	// The factory skips informers that already run.
	c.factory.Start(c.stopCh)
}

// GetLive reads the complete object, for kinds that stripForCache trims.
func (c *Cache) GetLive(ctx context.Context, gvr schema.GroupVersionResource, namespace, name string) (*unstructured.Unstructured, error) {
	ri := c.dynClient.Resource(gvr)
	if namespace != "" && namespace != kube.ClusterScope {
		return ri.Namespace(namespace).Get(ctx, name, metav1.GetOptions{})
	}
	return ri.Get(ctx, name, metav1.GetOptions{})
}

func (c *Cache) Client() kubernetes.Interface { return c.client }

// MetricsClient may return nil.
func (c *Cache) MetricsClient() metricsversioned.Interface { return c.metrics }

var ErrAmbiguousKind = errors.New("ambiguous kind: specify Kind.group (Kind. for core)")

// ResolveKind accepts a bare kind only when discovery identifies a single resource.
func (c *Cache) ResolveKind(key string) (schema.GroupVersionResource, error) {
	kind, group, qualified := strings.Cut(key, ".")
	c.mu.Lock()
	defer c.mu.Unlock()
	var chosen schema.GroupVersionResource
	for _, r := range c.resources {
		if r.Kind != kind || qualified && r.GVR.Group != group {
			continue
		}
		if !chosen.Empty() {
			return schema.GroupVersionResource{}, ErrAmbiguousKind
		}
		chosen = r.GVR
	}
	return chosen, nil
}

// KindShortNames returns each kind's first API short name. If two groups share a kind, the smallest group
// name wins, so that the result is stable.
func (c *Cache) KindShortNames() map[string]string {
	c.mu.Lock()
	defer c.mu.Unlock()
	winningGroup := map[string]string{}
	out := map[string]string{}
	for _, r := range c.resources {
		if len(r.ShortNames) == 0 || r.ShortNames[0] == "" {
			continue
		}
		if g, ok := winningGroup[r.Kind]; ok && g <= r.GVR.Group {
			continue
		}
		winningGroup[r.Kind] = r.GVR.Group
		out[r.Kind] = r.ShortNames[0]
	}
	return out
}

// WaitForNamespacesSync is WaitSettled for namespaces alone, so that callers can wait longer for one LIST.
func (c *Cache) WaitForNamespacesSync(ctx context.Context) bool {
	c.mu.Lock()
	r, ok := c.resources[namespacesGVR]
	c.mu.Unlock()
	if !ok {
		return true
	}
	return cache.WaitForCacheSync(ctx.Done(), c.settled(r))
}

func (c *Cache) ListNamespaces() []string {
	c.mu.Lock()
	r, ok := c.resources[namespacesGVR]
	c.mu.Unlock()
	if !ok {
		return nil
	}
	var names []string
	for _, obj := range r.Informer.GetIndexer().List() {
		if m, ok := obj.(metav1.Object); ok {
			names = append(names, m.GetName())
		}
	}
	slices.Sort(names)
	return names
}

// Subscribe returns a channel that signals cache changes, with bursts coalesced into one signal, and a
// function that ends the subscription.
func (c *Cache) Subscribe() (<-chan struct{}, func()) {
	c.mu.Lock()
	defer c.mu.Unlock()
	if c.subs == nil {
		c.subs = map[int]chan struct{}{}
	}
	id := c.nextSub
	c.nextSub++
	ch := make(chan struct{}, 1)
	c.subs[id] = ch
	return ch, func() {
		c.mu.Lock()
		defer c.mu.Unlock()
		if existing, ok := c.subs[id]; ok {
			delete(c.subs, id)
			close(existing)
		}
	}
}

func (c *Cache) notify() {
	c.mu.Lock()
	defer c.mu.Unlock()
	for _, ch := range c.subs {
		select {
		case ch <- struct{}{}:
		default:
		}
	}
}

// stop runs from Shutdown and from Start's context, maybe at the same time.
func (c *Cache) stop() {
	c.stopOnce.Do(func() { close(c.stopCh) })
}

// Shutdown waits for the informer goroutines to end.
func (c *Cache) Shutdown() {
	c.stop()
	c.factory.Shutdown()
}
