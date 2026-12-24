// Package api serves kd's HTTP API: namespace health, resource graphs, manifests, events, and logs.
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

const ClusterScopeNamespace = kube.ClusterScope

type Store interface {
	ListNamespaces() []string
	WaitForNamespacesSync(ctx context.Context) bool
	WaitSettled(ctx context.Context) bool
	SnapshotNamespace(namespace string) []runtime.Object
	SnapshotNodesAndPods() []runtime.Object
	Subscribe() (<-chan struct{}, func())
	Client() kubernetes.Interface
	// MetricsClient may return nil.
	MetricsClient() metricsversioned.Interface
	ResolveKind(key string) (schema.GroupVersionResource, error)
	KindShortNames() map[string]string
	GetLive(ctx context.Context, gvr schema.GroupVersionResource, namespace, name string) (*unstructured.Unstructured, error)
}

type Contexts interface {
	Get(ctx context.Context, name string) (Store, error)
	List() []registry.ContextInfo
	Default() string
	Enabled() bool
}

type API struct {
	contexts Contexts
	enforcer *rbac.Enforcer
	// debounce coalesces a burst of cache changes into one graph build.
	debounce time.Duration
	// namespacesRefresh limits how often the health rollup reads every visible namespace.
	namespacesRefresh time.Duration

	closing      context.Context
	closeStreams context.CancelFunc
}

func New(contexts Contexts, enforcer *rbac.Enforcer) *API {
	closing, closeStreams := context.WithCancel(context.Background())
	return &API{
		contexts:          contexts,
		enforcer:          enforcer,
		debounce:          300 * time.Millisecond,
		namespacesRefresh: 15 * time.Second,
		closing:           closing,
		closeStreams:      closeStreams,
	}
}

// CloseStreams ends every SSE stream; otherwise each would last as long as its viewer.
func (a *API) CloseStreams() { a.closeStreams() }

func (a *API) stream(next http.HandlerFunc) http.HandlerFunc {
	return func(w http.ResponseWriter, r *http.Request) {
		ctx, cancel := context.WithCancel(r.Context())
		defer cancel()
		defer context.AfterFunc(a.closing, cancel)()
		next(w, r.WithContext(ctx))
	}
}

// FromRegistry adapts Registry.Get, whose *store.Cache result does not match the interface's Store result.
func FromRegistry(r *registry.Registry) Contexts { return registryAdapter{r} }

type registryAdapter struct{ *registry.Registry }

func (a registryAdapter) Get(ctx context.Context, name string) (Store, error) {
	return a.Registry.Get(ctx, name)
}

// Routes expects the auth middleware around it. /contexts has no {ctx}, because the client calls it to
// learn the names.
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

func (a *API) authorize(w http.ResponseWriter, r *http.Request, namespace, resource, action string) (auth.Identity, bool) {
	return a.authorizeAny(w, r, namespace, []string{resource}, action)
}

// authorizeAny passes if the policy allows any of the resource classes and denies none of them.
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
	Status string `json:"status"` // "pending" | "syncing" | "ready" | "error"
	Error  string `json:"error,omitempty"`
}

type contextsResponse struct {
	// Enabled is false in in-cluster mode, which has no contexts to switch between.
	Enabled  bool           `json:"enabled"`
	Default  string         `json:"default"`
	Contexts []contextEntry `json:"contexts"`
	// Build is here because the client loads this response at startup anyway.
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
	// Health is the worst health of any resource in the namespace.
	Health string `json:"health"`
	// NonReady excludes Unknown resources, which are noise.
	NonReady int `json:"nonReady,omitempty"`
}

func (a *API) handleNamespaces(w http.ResponseWriter, r *http.Request) {
	store, ok := a.resolveStore(w, r, "list")
	if !ok {
		return
	}
	waitForNamespaceSync(r.Context(), store)
	waitForSettledCache(r.Context(), store)
	writeJSON(w, namespacesResponse{Namespaces: a.namespaceEntries(store)})
}

func waitForNamespaceSync(ctx context.Context, store Store) {
	ctx, cancel := context.WithTimeout(ctx, 10*time.Second)
	defer cancel()
	store.WaitForNamespacesSync(ctx)
}

// A partial cache can make healthy namespaces look degraded, and a partial snapshot replaces the
// graph of a reconnecting tab. The bound keeps one slow LIST from holding the stream.
func waitForSettledCache(ctx context.Context, store Store) {
	ctx, cancel := context.WithTimeout(ctx, 2*time.Second)
	defer cancel()
	store.WaitSettled(ctx)
}

func (a *API) namespaceEntries(store *viewerStore) []namespaceEntry {
	id := store.id
	visible := a.enforcer.VisibleNamespaces(id.User, id.Groups, store.ListNamespaces())
	out := make([]namespaceEntry, 0, len(visible)+1)
	// This must be the check of handleGraph, so that the entry appears only if opening it succeeds.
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
	// ShortNames is discovery metadata, not resource data, so it needs no namespace authorization.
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
	// The client filters and groups the full graph itself.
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
	// The cached CRD lacks its OpenAPI schema (see stripForCache). The cache has already decided existence
	// and access, and it is the fallback.
	if kind.String() == "CustomResourceDefinition.apiextensions.k8s.io" {
		if live, err := store.GetLive(r.Context(), gvr, ns, name); err == nil {
			obj = live
		}
	}
	writeManifest(w, presentable(obj), r.URL.Query().Get("format"))
}

func writeJSON(w http.ResponseWriter, v any) {
	w.Header().Set("Content-Type", "application/json")
	// The headers are already sent, so an encoding error cannot be reported.
	_ = json.NewEncoder(w).Encode(v)
}
