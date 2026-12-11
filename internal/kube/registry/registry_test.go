package registry_test

import (
	"context"
	"errors"
	"sync"
	"sync/atomic"
	"testing"
	"testing/synctest"
	"time"

	"k8s.io/apimachinery/pkg/apis/meta/v1/unstructured"
	"k8s.io/apimachinery/pkg/runtime"
	"k8s.io/client-go/dynamic"
	dynamicfake "k8s.io/client-go/dynamic/fake"
	"k8s.io/client-go/kubernetes"
	"k8s.io/client-go/kubernetes/fake"
	"k8s.io/client-go/kubernetes/scheme"

	"github.com/motoki317/kd/internal/kube/discovery"
	"github.com/motoki317/kd/internal/kube/registry"
	"github.com/motoki317/kd/internal/kube/store"
)

// fakeClients builds typed + dynamic fake clients with the given unstructured seed objects
// present in the dynamic cache. The registry tests don't exercise the typed clientset, but
// store.New needs a non-nil typed client for discovery wiring.
func fakeClients(seed ...*unstructured.Unstructured) registry.Clients {
	objs := make([]runtime.Object, 0, len(seed))
	for _, s := range seed {
		objs = append(objs, s)
	}
	return registry.Clients{
		Typed:   fake.NewSimpleClientset(),
		Dynamic: dynamicfake.NewSimpleDynamicClient(scheme.Scheme, objs...),
	}
}

func nsObj(name string) *unstructured.Unstructured {
	return &unstructured.Unstructured{Object: map[string]any{
		"apiVersion": "v1",
		"kind":       "Namespace",
		"metadata":   map[string]any{"name": name, "uid": "ns-" + name},
	}}
}

func TestInClusterServesSingleContext(t *testing.T) {
	r := registry.NewInCluster(fakeClients(nsObj("shop")), store.Options{})

	if r.Enabled() {
		t.Error("Enabled() = true, want false in in-cluster mode (UI switcher hidden)")
	}
	if r.Default() != registry.InClusterContext {
		t.Errorf("Default() = %q, want %q", r.Default(), registry.InClusterContext)
	}
	ctx, cancel := context.WithTimeout(context.Background(), 4*time.Second)
	defer cancel()
	cache, err := r.Get(ctx, registry.InClusterContext)
	if err != nil {
		t.Fatalf("Get in-cluster: %v", err)
	}
	if cache == nil {
		t.Fatal("Get returned nil cache")
	}
	// In-cluster mode currently uses the live discovery client, but the fake typed
	// clientset's discovery returns nil for ServerPreferredResources, so no informers are
	// registered. ListNamespaces returns nil in that case — which is fine to assert: the
	// registry built the cache without error, and routing to the in-cluster context works.
	_ = cache.ListNamespaces()
	// List() reflects the lazily-registered sentinel (knownNamesLocked's entries branch, distinct
	// from kubeconfig mode's up-front context slice): exactly the one accessed in-cluster context.
	if got := r.List(); len(got) != 1 || got[0].Name != registry.InClusterContext {
		t.Errorf("List() = %+v, want one entry named %q", got, registry.InClusterContext)
	}
	// Unknown context name is rejected, even in in-cluster mode.
	if _, err := r.Get(ctx, "prod"); !errors.Is(err, registry.ErrUnknownContext) {
		t.Errorf("Get unknown context error = %v, want ErrUnknownContext", err)
	}
}

// TestConcurrentGetBuildsOnce verifies that concurrent first-callers share a single build —
// the registry must not double-instantiate a store.Cache (which would spawn duplicate informers).
func TestConcurrentGetBuildsOnce(t *testing.T) {
	var builds int32
	clients := fakeClients()
	r := registry.NewWithBuilder("alpha", []string{"alpha"}, store.Options{}, func(name string) (registry.Clients, error) {
		atomic.AddInt32(&builds, 1)
		return clients, nil
	})

	ctx, cancel := context.WithTimeout(context.Background(), 4*time.Second)
	defer cancel()
	var wg sync.WaitGroup
	for i := 0; i < 8; i++ {
		wg.Add(1)
		go func() {
			defer wg.Done()
			if _, err := r.Get(ctx, "alpha"); err != nil {
				t.Errorf("Get: %v", err)
			}
		}()
	}
	wg.Wait()
	if got := atomic.LoadInt32(&builds); got != 1 {
		t.Errorf("builds = %d, want 1 (single-flight broken — would spawn duplicate informers)", got)
	}
}

func TestGetUnknownContext(t *testing.T) {
	loader := registry.NewWithBuilder("alpha", []string{"alpha", "beta"}, store.Options{}, func(string) (registry.Clients, error) {
		return fakeClients(), nil
	})
	if _, err := loader.Get(context.Background(), "gamma"); !errors.Is(err, registry.ErrUnknownContext) {
		t.Errorf("err = %v, want ErrUnknownContext", err)
	}
}

func TestBuildErrorSurfacesInList(t *testing.T) {
	want := errors.New("boom")
	r := registry.NewWithBuilder("alpha", []string{"alpha"}, store.Options{}, func(string) (registry.Clients, error) {
		return registry.Clients{}, want
	})
	ctx, cancel := context.WithTimeout(context.Background(), 2*time.Second)
	defer cancel()
	if _, err := r.Get(ctx, "alpha"); !errors.Is(err, want) {
		t.Errorf("Get err = %v, want %v wrapped", err, want)
	}
	infos := r.List()
	if len(infos) != 1 || infos[0].Status != registry.StatusError || infos[0].Error == "" {
		t.Errorf("List = %+v, want one error entry with message", infos)
	}
}

// keep imports honest if signatures shift
var (
	_ kubernetes.Interface = (kubernetes.Interface)(nil)
	_ dynamic.Interface    = (dynamic.Interface)(nil)
)

func TestFailedBuildCooldown(t *testing.T) {
	synctest.Test(t, func(t *testing.T) {
		var builds atomic.Int32
		want := errors.New("temporarily unavailable")
		r := registry.NewWithBuilder("alpha", []string{"alpha"}, store.Options{}, func(string) (registry.Clients, error) {
			builds.Add(1)
			time.Sleep(2 * time.Second)
			return registry.Clients{}, want
		})
		for attempt := 1; attempt <= 2; attempt++ {
			var callers sync.WaitGroup
			for range 32 {
				callers.Go(func() {
					if _, err := r.Get(t.Context(), ""); !errors.Is(err, want) {
						t.Errorf("Get: %v, want %v", err, want)
					}
				})
			}
			callers.Wait()
			time.Sleep(time.Second - time.Nanosecond)
			if _, err := r.Get(t.Context(), ""); !errors.Is(err, want) {
				t.Fatalf("Get during cooldown: %v, want %v", err, want)
			}
			if got := int(builds.Load()); got != attempt {
				t.Fatalf("builds = %d, want %d", got, attempt)
			}
			time.Sleep(time.Nanosecond)
		}
	})
}

type discoverFunc func(context.Context) ([]discovery.Resource, error)

func (f discoverFunc) Discover(ctx context.Context) ([]discovery.Resource, error) { return f(ctx) }

func TestRetryAfterDiscoveryError(t *testing.T) {
	want := errors.New("discovery unavailable")
	started := make(chan context.Context, 1)
	release := make(chan struct{})
	defer close(release)
	var calls atomic.Int32
	disc := discoverFunc(func(ctx context.Context) ([]discovery.Resource, error) {
		if calls.Add(1) == 1 {
			return nil, want
		}
		started <- ctx
		<-release
		return nil, nil
	})
	r := registry.NewInCluster(fakeClients(), store.Options{Discoverer: disc})
	if err := r.Prewarm(t.Context(), ""); !errors.Is(err, want) {
		t.Fatalf("Prewarm: %v, want %v", err, want)
	}
	time.Sleep(time.Second)
	ctx, cancel := context.WithCancel(t.Context())
	defer cancel()
	result := make(chan error, 1)
	go func() { _, err := r.Get(ctx, ""); result <- err }()
	select {
	case buildCtx := <-started:
		cancel()
		select {
		case err := <-result:
			if !errors.Is(err, context.Canceled) {
				t.Fatalf("canceled Get: %v", err)
			}
		case <-time.After(time.Second):
			t.Fatal("Get did not return after caller cancellation")
		}
		if err := buildCtx.Err(); err != nil {
			t.Fatalf("canceling Get canceled cache startup: %v", err)
		}
	case err := <-result:
		t.Fatalf("retry did not start: %v", err)
	}
	if got := r.List()[0]; got.Status != registry.StatusSyncing || got.Error != "" {
		t.Fatalf("during retry: %+v", got)
	}
	release <- struct{}{}
	cache, err := r.Get(t.Context(), "")
	if err != nil || cache == nil {
		t.Fatalf("after retry: cache=%p err=%v", cache, err)
	}
	if got := r.List()[0]; got.Status != registry.StatusReady || got.Error != "" {
		t.Fatalf("after retry: %+v", got)
	}
	if calls.Load() != 2 {
		t.Fatalf("discovery calls = %d, want 2", calls.Load())
	}
}
