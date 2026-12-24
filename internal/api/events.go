package api

import (
	"cmp"
	"context"
	"net/http"
	"slices"
	"time"

	corev1 "k8s.io/api/core/v1"
	"k8s.io/apimachinery/pkg/api/meta"
	metav1 "k8s.io/apimachinery/pkg/apis/meta/v1"
	"k8s.io/apimachinery/pkg/runtime"

	"github.com/motoki317/kd/internal/kube/graph"
)

// Events are too numerous to watch (see store.DefaultSkipKinds), so the stream polls the API server and
// sends only changes.
const eventStreamInterval = 8 * time.Second

type eventEntry struct {
	Type    string `json:"type"` // Normal | Warning
	Reason  string `json:"reason"`
	Message string `json:"message"`
	Count   int32  `json:"count"`
	Last    string `json:"last"`             // RFC 3339
	Source  string `json:"source,omitempty"` // "Kind/name" of the involved object
}

type eventsResponse struct {
	Events []eventEntry `json:"events"`
}

// Access to the resource is not enough: resourceEvents also drops events that the policy denies.
func (a *API) handleResourceEvents(w http.ResponseWriter, r *http.Request) {
	ns, name := r.PathValue("ns"), r.PathValue("name")
	store, ok := a.resolveStore(w, r, "get")
	if !ok {
		return
	}
	kind, _, ok := resolveKind(w, r, store)
	if !ok {
		return
	}
	if _, ok := a.authorizeAny(w, r, ns, resourceClasses(kind.Kind, kind.Group), "get"); !ok {
		return
	}
	events, found, err := resourceEvents(r.Context(), store, ns, kind.String(), name)
	if !found {
		http.Error(w, "not found", http.StatusNotFound)
		return
	}
	if err != nil {
		http.Error(w, "failed to list events", http.StatusBadGateway)
		return
	}
	writeJSON(w, eventsResponse{Events: events})
}

func (a *API) handleResourceEventStream(w http.ResponseWriter, r *http.Request) {
	ns, name := r.PathValue("ns"), r.PathValue("name")
	store, ok := a.resolveStore(w, r, "get")
	if !ok {
		return
	}
	kind, _, ok := resolveKind(w, r, store)
	if !ok {
		return
	}
	if _, ok := a.authorizeAny(w, r, ns, resourceClasses(kind.Kind, kind.Group), "get"); !ok {
		return
	}
	flusher := prepareSSE(w)
	if flusher == nil {
		return
	}

	// A deleted resource gets an empty list, not an error: the graph stream reports the deletion.
	var sent []eventEntry
	have := false
	push := func() bool {
		events, _, err := resourceEvents(r.Context(), store, ns, kind.String(), name)
		if err != nil {
			return true // probably transient; retry on the next tick
		}
		if events == nil {
			events = []eventEntry{}
		}
		if have && slices.Equal(sent, events) {
			return true
		}
		sent, have = events, true
		if !writeSSE(w, "events", eventsResponse{Events: events}) {
			return false
		}
		flusher.Flush()
		return true
	}

	if !push() {
		return
	}
	poll := time.NewTicker(eventStreamInterval)
	defer poll.Stop()
	heartbeat := time.NewTicker(sseHeartbeatInterval)
	defer heartbeat.Stop()
	for {
		select {
		case <-r.Context().Done():
			return
		case <-poll.C:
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

// resourceEvents lists every namespace for a cluster-scoped resource, whose events have no fixed
// namespace. found is false when the resource is not in the graph.
func resourceEvents(ctx context.Context, store *viewerStore, ns, kind, name string) (events []eventEntry, found bool, err error) {
	snapshot := store.SnapshotNamespace(ns)
	g := graph.Build(snapshot)
	rootID := g.NodeID(objectNamespace(ns), kind, name)
	if rootID == "" {
		return nil, false, nil
	}
	// The events that explain a controller's state, such as scheduling and image pulls, land on its pods.
	uids := make(map[string]bool)
	for _, id := range g.DescendantIDs(rootID) {
		uids[id] = true
	}
	addKubeletUIDs(uids, snapshot)
	eventsNS := ns
	if eventsNS == ClusterScopeNamespace {
		eventsNS = metav1.NamespaceAll
	}
	list, err := store.Client().CoreV1().Events(eventsNS).List(ctx, metav1.ListOptions{})
	if err != nil {
		return nil, true, err
	}
	evs := make([]runtime.Object, len(list.Items))
	for i := range list.Items {
		evs[i] = &list.Items[i]
	}
	return eventsFor(store.visible(evs), uids, kind, name), true, nil
}

// addKubeletUIDs adds the UIDs that a kubelet puts in events about objects it does not know from the
// API server: a Node's own name (through Kubernetes 1.34), and a static pod's local UID.
func addKubeletUIDs(uids map[string]bool, objs []runtime.Object) {
	for _, obj := range objs {
		m, err := meta.Accessor(obj)
		if err != nil || !uids[string(m.GetUID())] {
			continue
		}
		if apiVersion, kind := graph.GVKOf(obj); apiVersion == "v1" && kind == "Node" {
			uids[m.GetName()] = true
		}
		if uid := m.GetAnnotations()[corev1.MirrorPodAnnotationKey]; uid != "" {
			uids[uid] = true
		}
	}
}

// An event without a UID matches the root by kind and name.
func eventsFor(objs []runtime.Object, uids map[string]bool, rootKind, rootName string) []eventEntry {
	var out []eventEntry
	for _, o := range objs {
		ev, ok := o.(*corev1.Event)
		if !ok {
			continue
		}
		io := ev.InvolvedObject
		byUID := io.UID != "" && uids[string(io.UID)]
		byName := io.UID == "" && io.APIVersion != "" && graph.QualifiedKind(io.APIVersion, io.Kind) == rootKind && io.Name == rootName
		if !byUID && !byName {
			continue
		}
		out = append(out, eventEntry{
			Type:    ev.Type,
			Reason:  ev.Reason,
			Message: ev.Message,
			Count:   max(ev.Count, 1),
			Last:    lastSeen(ev),
			Source:  io.Kind + "/" + io.Name,
		})
	}
	// Warnings break ties. The other fields make the order total: an order that varies between two LISTs
	// would look like a change to the event stream.
	slices.SortFunc(out, func(a, b eventEntry) int {
		return cmp.Or(
			-cmp.Compare(a.Last, b.Last),
			typeRank(b.Type)-typeRank(a.Type),
			cmp.Compare(a.Reason, b.Reason),
			cmp.Compare(a.Source, b.Source),
			cmp.Compare(a.Message, b.Message),
			cmp.Compare(b.Count, a.Count),
		)
	})
	return out
}

// lastSeen falls back because clients of events.k8s.io/v1 leave the legacy LastTimestamp empty.
func lastSeen(ev *corev1.Event) string {
	if !ev.LastTimestamp.IsZero() {
		return ev.LastTimestamp.UTC().Format(time.RFC3339)
	}
	if ev.Series != nil && !ev.Series.LastObservedTime.IsZero() {
		return ev.Series.LastObservedTime.UTC().Format(time.RFC3339)
	}
	if !ev.EventTime.IsZero() {
		return ev.EventTime.UTC().Format(time.RFC3339)
	}
	return ev.CreationTimestamp.UTC().Format(time.RFC3339)
}

func typeRank(t string) int {
	if t == corev1.EventTypeWarning {
		return 1
	}
	return 0
}
