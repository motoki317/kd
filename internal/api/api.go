// Package api serves kd's HTTP API: the RBAC-filtered namespace list, per-namespace
// relationship graphs (snapshot + SSE patch feed), resource detail, and pod log streaming.
// Reads are served from the informer cache; every request is authorized via the declarative
// policy (policy.yaml, internal/rbac).
package api

import (
	"context"
	"encoding/json"
	"errors"
	"net/http"
	"time"

	"k8s.io/apimachinery/pkg/apis/meta/v1/unstructured"
	"k8s.io/apimachinery/pkg/runtime"
	"k8s.io/apimachinery/pkg/runtime/schema"
	"k8s.io/client-go/kubernetes"
	metricsversioned "k8s.io/metrics/pkg/client/clientset/versioned"

	"github.com/motoki317/kd/internal/auth"
	"github.com/motoki317/kd/internal/kube"
	"github.com/motoki317/kd/internal/kube/graph"
	"github.com/motoki317/kd/internal/kube/registry"
	"github.com/motoki317/kd/internal/rbac"
	"github.com/motoki317/kd/internal/version"
)

// ClusterScopeNamespace identifies cluster-scoped resources in API URLs.
const ClusterScopeNamespace = kube.ClusterScope

// Store is the read surface the API needs from a single context's informer cache.
type Store interface {
	ListNamespaces() []string
	// WaitForNamespacesSync blocks until the namespaces informer has done its initial LIST (or ctx
	// is done) so a freshly-built context serves its FULL namespace list, not a half-synced partial.
	WaitForNamespacesSync(ctx context.Context) bool
	// WaitForCacheSync blocks until every started resource informer has done its initial LIST (or ctx
	// is done), reporting whether all synced. The namespace-health rollup waits on it briefly so a
	// cold context summarizes a settled cache, not a half-synced one that flashes false Degraded.
	WaitForCacheSync(ctx context.Context) bool
	SnapshotNamespace(namespace string) []runtime.Object
	// SnapshotNodesAndPods returns all Nodes + all Pods cluster-wide, for the capacity (Nodes)
	// view, which shows every namespace's pods on each node regardless of the selected namespace.
	SnapshotNodesAndPods() []runtime.Object
	Subscribe() (<-chan struct{}, func())
	Client() kubernetes.Interface
	// MetricsClient exposes the metrics-server client for the live usage feed; nil when
	// metrics-server is unavailable (the usage feed then degrades to a no-op).
	MetricsClient() metricsversioned.Interface
	ResolveKind(key string) (schema.GroupVersionResource, error)
	// KindShortNames maps each registered kind to its API short name, for client-side labels.
	KindShortNames() map[string]string
	// GetLive fetches one object straight from the apiserver, bypassing the trimmed cache. The
	// detail view uses it for kinds whose cached copy is intentionally stripped (CRDs lose their
	// OpenAPI schema) so the drawer can still render the complete manifest.
	GetLive(ctx context.Context, gvr schema.GroupVersionResource, namespace, name string) (*unstructured.Unstructured, error)
}

// Contexts is the registry surface the API depends on. *registry.Registry satisfies it;
// tests can supply a single-context fake.
type Contexts interface {
	Get(ctx context.Context, name string) (Store, error)
	List() []registry.ContextInfo
	Default() string
	Enabled() bool
}

// API holds the dependencies shared by all handlers.
type API struct {
	contexts Contexts
	enforcer *rbac.Enforcer
	// debounce coalesces a burst of cache changes before recomputing a stream's graph.
	debounce time.Duration
	// namespacesRefresh throttles the sidebar health rollup, which spans every visible namespace.
	namespacesRefresh time.Duration
	// heartbeatInterval lets the hanging-metrics test observe a resumed graph loop without waiting
	// for the production heartbeat cadence.
	heartbeatInterval time.Duration
	// usageTimeout keeps a slow metrics call from blocking graph events: one 15s heartbeat interval
	// plus this 10s bound remains below the client's shared 40s stale-stream threshold.
	usageTimeout time.Duration

	closing      context.Context
	closeStreams context.CancelFunc
}

// New constructs an API over the given context registry and authorization enforcer.
func New(contexts Contexts, enforcer *rbac.Enforcer) *API {
	closing, closeStreams := context.WithCancel(context.Background())
	return &API{
		contexts:          contexts,
		enforcer:          enforcer,
		debounce:          300 * time.Millisecond,
		namespacesRefresh: 15 * time.Second,
		heartbeatInterval: sseHeartbeatInterval,
		usageTimeout:      10 * time.Second,
		closing:           closing,
		closeStreams:      closeStreams,
	}
}

// CloseStreams ends every SSE stream, which would otherwise last as long as its viewer. Other
// requests finish on their own.
func (a *API) CloseStreams() { a.closeStreams() }

func (a *API) stream(next http.HandlerFunc) http.HandlerFunc {
	return func(w http.ResponseWriter, r *http.Request) {
		ctx, cancel := context.WithCancel(r.Context())
		defer cancel()
		defer context.AfterFunc(a.closing, cancel)()
		next(w, r.WithContext(ctx))
	}
}

// FromRegistry adapts *registry.Registry to Contexts. Registry.Get returns the concrete
// *store.Cache, which satisfies Store structurally — Go's nominal typing needs this method
// shim to bridge the return-type difference.
func FromRegistry(r *registry.Registry) Contexts { return registryAdapter{r} }

type registryAdapter struct{ *registry.Registry }

func (a registryAdapter) Get(ctx context.Context, name string) (Store, error) {
	return a.Registry.Get(ctx, name)
}

// Routes registers the API endpoints and returns the handler. Callers wrap it with the auth
// middleware so every handler can read the identity from the request context.
//
// Every namespaced route lives under /api/v1/contexts/{ctx}/... so handlers can resolve the
// per-context cache from the path. /api/v1/contexts itself is unprefixed: the client calls it
// before it has a context to ask for.
func (a *API) Routes() http.Handler {
	mux := http.NewServeMux()
	mux.HandleFunc("GET /api/v1/contexts", a.handleContexts)
	mux.HandleFunc("GET /api/v1/contexts/{ctx}/namespaces", a.handleNamespaces)
	mux.HandleFunc("GET /api/v1/contexts/{ctx}/namespaces/stream", a.stream(a.handleNamespacesStream))
	mux.HandleFunc("GET /api/v1/contexts/{ctx}/kinds", a.handleKinds)
	mux.HandleFunc("GET /api/v1/contexts/{ctx}/namespaces/{ns}/graph", a.handleGraph)
	mux.HandleFunc("GET /api/v1/contexts/{ctx}/namespaces/{ns}/graph/stream", a.stream(a.handleGraphStream))
	mux.HandleFunc("GET /api/v1/contexts/{ctx}/namespaces/{ns}/resources/{kind}/{name}", a.handleResource)
	mux.HandleFunc("GET /api/v1/contexts/{ctx}/namespaces/{ns}/resources/{kind}/{name}/events", a.handleResourceEvents)
	mux.HandleFunc("GET /api/v1/contexts/{ctx}/namespaces/{ns}/resources/{kind}/{name}/events/stream", a.stream(a.handleResourceEventStream))
	mux.HandleFunc("GET /api/v1/contexts/{ctx}/namespaces/{ns}/resources/{kind}/{name}/log/stream", a.stream(a.handleResourceLogStream))
	return http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		ctx, cancel := context.WithCancel(r.Context())
		defer cancel()
		stop := context.AfterFunc(a.enforcer.Lifetime(), cancel)
		defer stop()
		mux.ServeHTTP(w, r.WithContext(ctx))
	})
}

// resolveStore looks up the per-context cache named by the {ctx} path parameter. Returns
// nil + writes an HTTP error (404 for unknown context, 503 for build failures) on miss.
func (a *API) resolveStore(w http.ResponseWriter, r *http.Request, action string) (*viewerStore, bool) {
	id, ok := a.requireIdentity(w, r)
	if !ok {
		return nil, false
	}
	name := r.PathValue("ctx")
	store, err := a.contexts.Get(r.Context(), name)
	if err != nil {
		if errors.Is(err, registry.ErrUnknownContext) {
			http.Error(w, "unknown context", http.StatusNotFound)
			return nil, false
		}
		http.Error(w, "context unavailable: "+err.Error(), http.StatusServiceUnavailable)
		return nil, false
	}
	return &viewerStore{Store: store, id: id, policy: a.enforcer, action: action}, true
}

// authorize resolves the caller and checks the policy, writing 401/403 and returning false on
// failure so handlers can `if id, ok := a.authorize(...); !ok { return }`.
func (a *API) authorize(w http.ResponseWriter, r *http.Request, namespace, resource, action string) (auth.Identity, bool) {
	return a.authorizeAny(w, r, namespace, []string{resource}, action)
}

// authorizeAny is the multi-class variant of authorize — allows if any of resources passes.
// Used by the kind-named endpoints (resource, events) to allow EITHER the legacy class
// (pods/nodes/workloads/…) or the GVR group rule to authorize.
func (a *API) authorizeAny(w http.ResponseWriter, r *http.Request, namespace string, resources []string, action string) (auth.Identity, bool) {
	id, ok := a.requireIdentity(w, r)
	if !ok {
		return id, false
	}
	if !a.enforcer.EnforceAny(id.User, id.Groups, namespace, resources, action) {
		http.Error(w, "forbidden", http.StatusForbidden)
		return id, false
	}
	return id, true
}

// Resolve once so both authorization and retrieval use the same API group.
func resolveKind(w http.ResponseWriter, r *http.Request, s Store) (schema.GroupKind, schema.GroupVersionResource, bool) {
	key := r.PathValue("kind")
	gvr, err := s.ResolveKind(key)
	if err != nil {
		http.Error(w, err.Error(), http.StatusConflict)
		return schema.GroupKind{}, gvr, false
	}
	if gvr.Empty() {
		http.Error(w, "not found", http.StatusNotFound)
		return schema.GroupKind{}, gvr, false
	}
	return schema.GroupKind{Kind: schema.ParseGroupKind(key).Kind, Group: gvr.Group}, gvr, true
}

func (a *API) requireIdentity(w http.ResponseWriter, r *http.Request) (auth.Identity, bool) {
	id, ok := auth.FromContext(r.Context())
	if !ok {
		http.Error(w, "unauthorized", http.StatusUnauthorized)
	}
	return id, ok
}

type contextEntry struct {
	Name   string `json:"name"`
	Status string `json:"status"`          // "pending" | "syncing" | "ready" | "error"
	Error  string `json:"error,omitempty"` // populated only when Status == "error"
}

type contextsResponse struct {
	// Enabled reports whether the UI switcher should be shown — false in in-cluster mode where
	// there is no real kubeconfig and only one cache exists.
	Enabled  bool           `json:"enabled"`
	Default  string         `json:"default"`
	Contexts []contextEntry `json:"contexts"`
	// Build rides the bootstrap response (already fetched on load) so the About card shows the
	// running binary's identity without a second request — see version.Get.
	Build version.Info `json:"build"`
}

func (a *API) handleContexts(w http.ResponseWriter, r *http.Request) {
	infos := a.contexts.List()
	entries := make([]contextEntry, 0, len(infos))
	for _, info := range infos {
		entries = append(entries, contextEntry{Name: info.Name, Status: string(info.Status), Error: info.Error})
	}
	writeJSON(w, contextsResponse{Enabled: a.contexts.Enabled(), Default: a.contexts.Default(), Contexts: entries, Build: version.Get()})
}

type namespacesResponse struct {
	Namespaces []namespaceEntry `json:"namespaces"`
}

type namespaceEntry struct {
	Name string `json:"name"`
	// Health is the worst resource health in the namespace, so the sidebar can flag trouble
	// without the user opening each one.
	Health string `json:"health"`
	// NonReady is how many resources are actionably not Healthy (Unknown is ignored as noise),
	// so the sidebar can convey the scale of trouble (3 degraded things vs 1) for triage at
	// cluster scale.
	NonReady int `json:"nonReady,omitempty"`
}

func (a *API) handleNamespaces(w http.ResponseWriter, r *http.Request) {
	store, ok := a.resolveStore(w, r, "list")
	if !ok {
		return
	}
	a.waitForNamespaceSync(r.Context(), store)
	writeJSON(w, namespacesResponse{Namespaces: a.namespaceEntries(store)})
}

// A partial cache can make healthy namespaces look degraded. Bound both waits so a denied
// watch cannot hold the sidebar open indefinitely.
func (a *API) waitForNamespaceSync(ctx context.Context, store Store) {
	waitCtx, cancel := context.WithTimeout(ctx, 10*time.Second)
	store.WaitForNamespacesSync(waitCtx)
	cancel()
	syncCtx, cancelSync := context.WithTimeout(ctx, 2*time.Second)
	store.WaitForCacheSync(syncCtx)
	cancelSync()
}

// namespaceEntries builds the RBAC-filtered per-namespace health list from the cache snapshot: the
// cluster pseudo-namespace pinned first (when the caller may open it), then every visible namespace
// with its worst-resource health. Cheap enough to recompute per change, but see the SSE stream's
// refresh throttle — it rolls up EVERY namespace, so it isn't recomputed on every store tick.
func (a *API) namespaceEntries(store *viewerStore) []namespaceEntry {
	id := store.id
	visible := a.enforcer.VisibleNamespaces(id.User, id.Groups, store.ListNamespaces())
	out := make([]namespaceEntry, 0, len(visible)+1)
	// The cluster pseudo-namespace is pinned first so the sidebar puts it above the real namespaces
	// (FR-004). Gate on the exact check the cluster graph drill-in performs (pods/list — see
	// handleGraph), so the entry appears iff opening it would succeed; a different class here (it used
	// to be nodes) shows rows that then 403.
	if a.enforcer.Enforce(id.User, id.Groups, kube.ClusterScope, "pods", "list") {
		cs := graph.SummarizeCluster(store.SnapshotNamespace(ClusterScopeNamespace))
		out = append(out, namespaceEntry{Name: ClusterScopeNamespace, Health: string(cs.Health), NonReady: cs.NonReady})
	}
	for _, n := range visible {
		s := graph.Summarize(store.SnapshotNamespace(n))
		out = append(out, namespaceEntry{Name: n, Health: string(s.Health), NonReady: s.NonReady})
	}
	return out
}

type kindsResponse struct {
	// ShortNames maps kind → API short name (e.g. "ConfigMap":"cm"). Cluster-wide discovery
	// metadata, not resource data, so it needs no per-namespace authorization beyond a resolvable
	// context — like /contexts itself.
	ShortNames map[string]string `json:"shortNames"`
}

func (a *API) handleKinds(w http.ResponseWriter, r *http.Request) {
	store, ok := a.resolveStore(w, r, "list")
	if !ok {
		return
	}
	writeJSON(w, kindsResponse{ShortNames: store.KindShortNames()})
}

func (a *API) handleGraph(w http.ResponseWriter, r *http.Request) {
	ns := r.PathValue("ns")
	if _, ok := a.authorize(w, r, ns, "pods", "list"); !ok {
		return
	}
	store, ok := a.resolveStore(w, r, "list")
	if !ok {
		return
	}
	// The full graph: the client projects relationship subsets and grouping itself.
	g := graph.Build(store.SnapshotNamespace(ns))
	writeJSON(w, g)
}

func (a *API) handleResource(w http.ResponseWriter, r *http.Request) {
	ns, name := r.PathValue("ns"), r.PathValue("name")
	store, ok := a.resolveStore(w, r, "get")
	if !ok {
		return
	}
	kind, gvr, ok := resolveKind(w, r, store)
	if !ok {
		return
	}
	if _, ok := a.authorizeAny(w, r, ns, resourceClasses(kind.Kind, kind.Group), "get"); !ok {
		return
	}
	obj, found := findResource(store.SnapshotNamespace(ns), objectNamespace(ns), kind.String(), name)
	if !found {
		http.Error(w, "not found", http.StatusNotFound)
		return
	}
	// CRDs are cached without their (huge) OpenAPI schema to save memory (see stripForCache);
	// fetch the full object live so the drawer renders the complete manifest. The cache decides
	// existence/authorization above; the live copy only enriches what's already visible, and a
	// fetch error falls back to the trimmed cache copy.
	if kind.String() == "CustomResourceDefinition.apiextensions.k8s.io" {
		if live, err := store.GetLive(r.Context(), gvr, ns, name); err == nil {
			obj = live
		}
	}
	writeManifest(w, presentable(obj), r.URL.Query().Get("format"))
}

func writeJSON(w http.ResponseWriter, v any) {
	w.Header().Set("Content-Type", "application/json")
	// Best-effort: headers are already sent, so a mid-encode failure (a dropped client
	// connection) can't be recovered or reported to the client.
	_ = json.NewEncoder(w).Encode(v)
}
