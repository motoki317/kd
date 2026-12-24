// Package registry builds one informer cache per kubeconfig context, on the first request for it.
package registry

import (
	"context"
	"errors"
	"fmt"
	"log/slog"
	"sync"
	"time"

	"k8s.io/client-go/dynamic"
	"k8s.io/client-go/kubernetes"
	"k8s.io/client-go/rest"
	metricsversioned "k8s.io/metrics/pkg/client/clientset/versioned"

	"github.com/motoki317/kd/internal/kube/kubeconfig"
	"github.com/motoki317/kd/internal/kube/store"
)

var ErrUnknownContext = errors.New("registry: unknown context")

// InClusterContext stands in for a context name, which the API paths need.
const InClusterContext = "in-cluster"

// Status describes a context's cache lifecycle as seen by callers.
type Status string

const (
	StatusPending Status = "pending" // not requested yet
	StatusSyncing Status = "syncing"
	StatusReady   Status = "ready" // watches started; snapshots can still be partial
	StatusError   Status = "error"
)

type ContextInfo struct {
	Name   string
	Status Status
	Error  string
}

// Clients holds what a Cache needs. Metrics may be nil.
type Clients struct {
	Typed   kubernetes.Interface
	Dynamic dynamic.Interface
	Metrics metricsversioned.Interface
}

func ClientsForConfig(cfg *rest.Config) (Clients, error) {
	cfg = rest.CopyConfig(cfg)
	// Every kind lists at startup, which client-go's default of 5 requests per second queues for
	// half a minute. API Priority and Fairness protects the API server instead.
	cfg.QPS = -1
	typed, err := kubernetes.NewForConfig(cfg)
	if err != nil {
		return Clients{}, err
	}
	dyn, err := dynamic.NewForConfig(cfg)
	if err != nil {
		return Clients{}, err
	}
	// Only the usage feed needs metrics, so kd runs without this client.
	metricsClient, _ := metricsversioned.NewForConfig(cfg)
	return Clients{Typed: typed, Dynamic: dyn, Metrics: metricsClient}, nil
}

type Registry struct {
	mode      mode
	current   string
	build     func(name string) (Clients, error)
	storeOpts store.Options

	// Empty in in-cluster mode.
	contexts []string

	mu      sync.Mutex
	entries map[string]*entry
}

type mode int

const (
	modeInCluster mode = iota
	modeKubeconfig
)

const buildRetryDelay = time.Second

type entry struct {
	retryAfter time.Time
	ready      chan struct{} // closed when the build ends, also on failure
	cache      *store.Cache
	err        error
	status     Status // guarded by Registry.mu
}

func NewInCluster(clients Clients, storeOpts store.Options) *Registry {
	return &Registry{
		mode:      modeInCluster,
		current:   InClusterContext,
		build:     func(string) (Clients, error) { return clients, nil },
		storeOpts: storeOpts,
		entries:   map[string]*entry{},
	}
}

func NewKubeconfig(loader *kubeconfig.Loader, storeOpts store.Options) *Registry {
	return NewWithBuilder(loader.Current(), loader.Contexts(), storeOpts, func(name string) (Clients, error) {
		cfg, err := loader.RESTConfig(name)
		if err != nil {
			return Clients{}, err
		}
		return ClientsForConfig(cfg)
	})
}

// NewWithBuilder lets tests supply fake clients.
func NewWithBuilder(current string, contexts []string, storeOpts store.Options, build func(name string) (Clients, error)) *Registry {
	return &Registry{
		mode:      modeKubeconfig,
		current:   current,
		contexts:  append([]string(nil), contexts...),
		build:     build,
		storeOpts: storeOpts,
		entries:   map[string]*entry{},
	}
}

// Enabled reports whether there are contexts to switch between.
func (r *Registry) Enabled() bool { return r.mode == modeKubeconfig }

func (r *Registry) Default() string { return r.current }

func (r *Registry) List() []ContextInfo {
	r.mu.Lock()
	defer r.mu.Unlock()
	names := r.knownNamesLocked()
	out := make([]ContextInfo, 0, len(names))
	for _, n := range names {
		info := ContextInfo{Name: n, Status: StatusPending}
		if e, ok := r.entries[n]; ok {
			info.Status = e.status
			if e.err != nil {
				info.Error = e.err.Error()
			}
		}
		out = append(out, info)
	}
	return out
}

// In-cluster mode lists its context only after the first Get.
func (r *Registry) knownNamesLocked() []string {
	if r.mode == modeKubeconfig {
		return r.contexts
	}
	out := make([]string, 0, len(r.entries))
	for n := range r.entries {
		out = append(out, n)
	}
	return out
}

// Get returns once the watches have started. Callers share a build, and a failed build is retried after
// buildRetryDelay. An empty name means the default context.
func (r *Registry) Get(ctx context.Context, name string) (*store.Cache, error) {
	if name == "" {
		name = r.current
	}
	if !r.known(name) {
		return nil, fmt.Errorf("%w: %q", ErrUnknownContext, name)
	}
	e := r.getOrCreate(name)
	select {
	case <-e.ready:
		return e.cache, e.err
	case <-ctx.Done():
		return nil, ctx.Err()
	}
}

// Prewarm waits for the initial sync, unlike Get.
func (r *Registry) Prewarm(ctx context.Context, name string) error {
	c, err := r.Get(ctx, name)
	if err != nil {
		return err
	}
	c.WaitSettled(ctx)
	return nil
}

func (r *Registry) known(name string) bool {
	if r.mode == modeInCluster {
		return name == InClusterContext
	}
	for _, n := range r.contexts {
		if n == name {
			return true
		}
	}
	return false
}

func (r *Registry) getOrCreate(name string) *entry {
	r.mu.Lock()
	defer r.mu.Unlock()
	if e := r.entries[name]; e != nil && (e.err == nil || time.Now().Before(e.retryAfter)) {
		return e
	}
	e := &entry{ready: make(chan struct{}), status: StatusSyncing}
	r.entries[name] = e
	go r.runBuild(name, e)
	return e
}

func (r *Registry) runBuild(name string, e *entry) {
	defer close(e.ready)
	// Prewarm logs the default context at startup; report context switches here.
	lazy := name != r.current
	connStart := time.Now()
	if lazy {
		slog.Info("connecting to cluster", "context", name)
	}
	clients, err := r.build(name)
	if err != nil {
		if lazy {
			slog.Error("cluster connection failed", "context", name, "err", err)
		}
		r.failBuild(e, err)
		return
	}
	c := store.New(clients.Typed, clients.Dynamic, clients.Metrics, r.storeOpts)
	// The cache outlives the request that builds it.
	startCtx := context.Background()
	if err := c.Start(startCtx); err != nil {
		if lazy {
			slog.Error("cluster connection failed", "context", name, "err", err)
		}
		r.failBuild(e, fmt.Errorf("registry: start cache for %q: %w", name, err))
		return
	}
	if lazy {
		slog.Info("cluster connected", "context", name, "took", time.Since(connStart).Round(time.Millisecond))
	}
	r.mu.Lock()
	e.cache = c
	e.status = StatusReady
	r.mu.Unlock()
}

func (r *Registry) failBuild(e *entry, err error) {
	r.mu.Lock()
	defer r.mu.Unlock()
	e.err = err
	e.status = StatusError
	e.retryAfter = time.Now().Add(buildRetryDelay)
}
