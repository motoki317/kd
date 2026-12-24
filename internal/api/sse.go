package api

import (
	"context"
	"encoding/json"
	"fmt"
	"net/http"
	"slices"
	"time"

	corev1 "k8s.io/api/core/v1"
	"k8s.io/apimachinery/pkg/api/meta"
	"k8s.io/apimachinery/pkg/apis/meta/v1/unstructured"
	"k8s.io/apimachinery/pkg/runtime"
	metricsversioned "k8s.io/metrics/pkg/client/clientset/versioned"

	"github.com/motoki317/kd/internal/kube/graph"
)

func (a *API) handleNamespacesStream(w http.ResponseWriter, r *http.Request) {
	store, ok := a.resolveStore(w, r, "list")
	if !ok {
		return
	}
	flusher := prepareSSE(w)
	if flusher == nil {
		return
	}

	changes, unsubscribe := store.Subscribe()
	defer unsubscribe()

	waitForNamespaceSync(r.Context(), store)
	waitForSettledCache(r.Context(), store)

	push := func() bool {
		if !writeSSE(w, "namespaces", namespacesResponse{Namespaces: a.namespaceEntries(store)}) {
			return false
		}
		flusher.Flush()
		return true
	}
	if !push() {
		return
	}

	refresh := time.NewTicker(a.namespacesRefresh)
	defer refresh.Stop()
	heartbeat := time.NewTicker(sseHeartbeatInterval)
	defer heartbeat.Stop()
	// A rollup covers every namespace, so a tick without changes skips it. An unchanged list is still sent:
	// the client overlays live summaries on the list, and only a newer list ends the overlay.
	dirty := false
	for {
		select {
		case <-r.Context().Done():
			return
		case <-changes:
			dirty = true
		case <-refresh.C:
			if !dirty {
				continue
			}
			dirty = false
			if !push() {
				return
			}
		case <-heartbeat.C:
			if !writeHeartbeat(w) {
				return
			}
			flusher.Flush()
		}
	}
}

// Proxies drop idle connections, and the client treats missing pings as a stalled stream.
const sseHeartbeatInterval = 15 * time.Second

func (a *API) handleGraphStream(w http.ResponseWriter, r *http.Request) {
	ns := r.PathValue("ns")
	id, ok := a.authorize(w, r, ns, "pods", "list")
	if !ok {
		return
	}
	store, ok := a.resolveStore(w, r, "list")
	if !ok {
		return
	}
	flusher := prepareSSE(w)
	if flusher == nil {
		return
	}

	changes, unsubscribe := store.Subscribe()
	defer unsubscribe()
	waitForSettledCache(r.Context(), store)

	clusterScope := ns == ClusterScopeNamespace
	canReadPodLogs := func(podNS string) bool {
		return a.enforcer.Enforce(id.User, id.Groups, podNS, "logs", "get")
	}
	// Loggable depends on the viewer's permissions, so streams must not share a graph.
	build := func() (*graph.Graph, graph.Summary) {
		display := store.SnapshotNamespace(ns)
		sourceSnapshot := display
		if clusterScope {
			sourceSnapshot = store.SnapshotNodesAndPods()
		}
		full := graph.BuildWithLogSources(display, authorizedLogSourcePods(sourceSnapshot, canReadPodLogs))
		return full, graph.SummarizeBuilt(full, clusterScope)
	}

	// Nodes, log sources, and usage must use the same viewer-scoped snapshot.
	buildCapacity := func(usage *graph.Usage) capacityPayload {
		snap := store.SnapshotNodesAndPods()
		sourcePods := authorizedLogSourcePods(snap, canReadPodLogs)
		// Terminal pods hold no reservation and would inflate a node's usage bars.
		snap = slices.DeleteFunc(snap, stoppedPod)
		g := graph.BuildWithLogSources(snap, sourcePods)
		return capacityPayload{Nodes: g.Nodes, Usage: joinUsage(usage, snap, uidOf)}
	}

	prev, prevSummary := build()
	if !writeSSE(w, "snapshot", prev) {
		return
	}
	if !writeSSE(w, "summary", prevSummary) {
		return
	}
	flusher.Flush()

	// A metrics LIST covers the whole cluster and can hang, so it runs beside the loop. Each result
	// triggers a capacity payload, and patches in between reuse the last one.
	var usage *graph.Usage
	samples := make(chan *graph.Usage)
	requestSample := func() {
		go func() {
			select {
			case samples <- sampleUsage(r.Context(), store.MetricsClient()):
			case <-r.Context().Done():
			}
		}()
	}
	requestSample()

	heartbeat := time.NewTicker(sseHeartbeatInterval)
	defer heartbeat.Stop()
	// metrics-server samples about every 15 s.
	usageTick := time.NewTicker(15 * time.Second)
	defer usageTick.Stop()
	// A fixed window: resetting it on each change could delay the update forever.
	debounce := time.NewTimer(0)
	if !debounce.Stop() {
		<-debounce.C
	}
	armed := false

	for {
		select {
		case <-r.Context().Done():
			return
		case <-changes:
			if !armed {
				armed = true
				debounce.Reset(a.debounce)
			}
		case <-debounce.C:
			armed = false
			next, nextSummary := build()
			graphChanged := false
			if patch := graph.Diff(prev, next); !patch.Empty() {
				if !writeSSE(w, "patch", patch) {
					return
				}
				flusher.Flush()
				graphChanged = true
			}
			if nextSummary != prevSummary {
				if !writeSSE(w, "summary", nextSummary) {
					return
				}
				flusher.Flush()
			}
			prev, prevSummary = next, nextSummary
			// Unrelated cache churn must not resend the cluster-wide payload on every debounce tick.
			// The next usage sample picks up changes outside this namespace.
			if graphChanged {
				if !writeSSE(w, "capacity", buildCapacity(usage)) {
					return
				}
				flusher.Flush()
			}
		case <-usageTick.C:
			requestSample()
		case sample := <-samples:
			// Resolved once: a recreated pod can reuse the name that an old sample measured.
			usage = joinUsage(sample, store.SnapshotNodesAndPods(), usageKeyOf)
			if !writeSSE(w, "capacity", buildCapacity(usage)) {
				return
			}
			flusher.Flush()
		case <-heartbeat.C:
			if !writeHeartbeat(w) {
				return
			}
			flusher.Flush()
		}
	}
}

func authorizedLogSourcePods(objs []runtime.Object, canRead func(string) bool) []runtime.Object {
	permissions := make(map[string]bool)
	var pods []runtime.Object
	for _, obj := range objs {
		apiVersion, kind := graph.GVKOf(obj)
		if apiVersion != "v1" || kind != "Pod" {
			continue
		}
		m, err := meta.Accessor(obj)
		if err != nil {
			continue
		}
		allowed, checked := permissions[m.GetNamespace()]
		if !checked {
			allowed = canRead(m.GetNamespace())
			permissions[m.GetNamespace()] = allowed
		}
		if allowed {
			pods = append(pods, obj)
		}
	}
	return pods
}

// usageTimeout ends a hanging metrics call before the next one starts.
const usageTimeout = 10 * time.Second

// sampleUsage keys usage by name because metrics-server reports no UIDs. It returns nil when usage is
// unavailable.
func sampleUsage(ctx context.Context, mc metricsversioned.Interface) *graph.Usage {
	if mc == nil {
		return nil
	}
	ctx, cancel := context.WithTimeout(ctx, usageTimeout)
	defer cancel()
	byName := func(ns, name string) (string, bool) { return usageKey(ns, name), true }
	sample, err := graph.BuildUsage(ctx, mc, byName, byName)
	if err != nil {
		return nil
	}
	return sample
}

// usageKey identifies a Pod, or a Node when ns is empty.
func usageKey(ns, name string) string { return ns + "/" + name }

func usageKeyOf(u *unstructured.Unstructured) string { return usageKey(u.GetNamespace(), u.GetName()) }

func uidOf(u *unstructured.Unstructured) string { return string(u.GetUID()) }

// joinUsage keys usage by UID and keeps only objects in snapshot, so that it never reveals an object the
// viewer may not see.
func joinUsage(usage *graph.Usage, snapshot []runtime.Object, keyOf func(*unstructured.Unstructured) string) *graph.Usage {
	if usage == nil {
		return nil
	}
	items := map[string]graph.ResourceUsage{}
	for _, obj := range snapshot {
		u, ok := obj.(*unstructured.Unstructured)
		if !ok || u.GetUID() == "" {
			continue
		}
		if item, ok := usage.Items[keyOf(u)]; ok {
			items[uidOf(u)] = item
		}
	}
	return &graph.Usage{Items: items}
}

func stoppedPod(obj runtime.Object) bool {
	switch o := obj.(type) {
	case *unstructured.Unstructured:
		if o.GetKind() != "Pod" {
			return false
		}
		phase, _, _ := unstructured.NestedString(o.Object, "status", "phase")
		return phase == string(corev1.PodSucceeded) || phase == string(corev1.PodFailed)
	case *corev1.Pod:
		return o.Status.Phase == corev1.PodSucceeded || o.Status.Phase == corev1.PodFailed
	default:
		return false
	}
}

// capacityPayload covers the whole cluster, because a node hosts pods of every namespace.
type capacityPayload struct {
	Nodes []graph.Node `json:"nodes"`
	Usage *graph.Usage `json:"usage,omitempty"`
}

func prepareSSE(w http.ResponseWriter) http.Flusher {
	flusher, ok := w.(http.Flusher)
	if !ok {
		http.Error(w, "streaming unsupported", http.StatusInternalServerError)
		return nil
	}
	h := w.Header()
	h.Set("Content-Type", "text/event-stream")
	h.Set("Cache-Control", "no-cache")
	h.Set("Connection", "keep-alive")
	// nginx would buffer the events otherwise.
	h.Set("X-Accel-Buffering", "no")
	return flusher
}

func writeSSE(w http.ResponseWriter, event string, data any) bool {
	payload, err := json.Marshal(data)
	if err != nil {
		return false
	}
	_, err = fmt.Fprintf(w, "event: %s\ndata: %s\n\n", event, payload)
	return err == nil
}

// EventSource hides comments and events without data from JavaScript, and the client needs the ping to
// notice a stalled stream.
func writeHeartbeat(w http.ResponseWriter) bool {
	return writeSSE(w, "ping", struct{}{})
}
