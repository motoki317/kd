package api

// Log streaming: the `log` SSE endpoint that tails a resource's logs — a single pod's, or the merged
// logs of every descendant pod of a workload. Split from sse.go (which owns the graph stream) so the
// two SSE endpoints read as separate files; they share only the writeSSE / setSSEHeaders helpers and
// the API/Store types in this package.

import (
	"bufio"
	"bytes"
	"context"
	"crypto/sha256"
	"errors"
	"io"
	"log/slog"
	"maps"
	"net/http"
	"strconv"
	"strings"
	"sync"
	"time"

	corev1 "k8s.io/api/core/v1"
	"k8s.io/apimachinery/pkg/runtime"
	"k8s.io/client-go/kubernetes"

	"github.com/motoki317/kd/internal/kube/graph"
)

type logLine struct {
	// Pod names the source pod so the client can label lines when a workload's logs are
	// aggregated across several pods. It is the pod's own name even for a single Pod.
	Pod string `json:"pod"`
	// Container names the source container, so the client can label and order the lines when a single
	// multi-container pod's logs are merged across every container (the allContainers mode).
	Container string `json:"container,omitempty"`
	// Time is the line's emission timestamp (RFC3339Nano), set only when the client asked for
	// timestamps; it lets the client order an interleaved aggregate by true emission time.
	Time string `json:"time,omitempty"`
	Line string `json:"line"`
}

// allContainers requests init, app, and ephemeral logs together so setup failures and debug output
// remain visible alongside app logs.
const allContainers = "__all__"

// handleResourceLogStream tails the logs of a resource as SSE `log` events. For a Pod that is the
// pod's own log; for a workload (Deployment, ReplicaSet, StatefulSet, ...) it is the merged logs of
// every descendant pod, so the developer reads one stream instead of opening each pod. Each line
// carries its source pod name.
func (a *API) handleResourceLogStream(w http.ResponseWriter, r *http.Request) {
	ns, kind, name := r.PathValue("ns"), r.PathValue("kind"), r.PathValue("name")
	id, ok := a.authorize(w, r, ns, "logs", "get")
	if !ok {
		return
	}
	// The cluster-scope log path merges pods from EVERY namespace (a Node's static pods ride along),
	// but the request was authorized only against the cluster pseudo-namespace. Re-check each
	// rode-along pod against ITS OWN namespace so a `Pod` addressed through `__cluster__` can't read
	// logs a namespace-scoped `logs` deny forbids. A plain namespace request already snapshots only
	// the one authorized namespace, so this predicate passes everything there (and isn't consulted).
	canReadPodLogs := func(podNS string) bool {
		return a.enforcer.Enforce(id.User, id.Groups, podNS, "logs", "get")
	}
	store, ok := a.resolveStore(w, r)
	if !ok {
		return
	}
	flusher, ok := w.(http.Flusher)
	if !ok {
		http.Error(w, "streaming unsupported", http.StatusInternalServerError)
		return
	}

	container := r.URL.Query().Get("container")
	tail := parseTail(r.URL.Query().Get("tailLines"))
	// "previous" returns the logs of the prior, crashed container (kubectl --previous) — the place a
	// CrashLoopBackOff reason actually lives. A terminated container can't be followed, so previous
	// implies a one-shot dump.
	previous := r.URL.Query().Get("previous") == "true"
	follow := !previous && r.URL.Query().Get("follow") != "false"
	timestamps := r.URL.Query().Get("timestamps") == "true"

	setSSEHeaders(w)
	flusher.Flush() // commit 200 + headers even before the first line (or when there are no pods)

	// This loop is the only writer to w; pod streamers fan into the shared channel.
	lines := make(chan logLine, 64)
	gone := make(chan struct{}, 1)
	if follow {
		// A supervisor keeps streamers running for the live descendant pod set, re-resolving so pods
		// created mid-rollout join the stream. It never closes `lines`; the writer loop below ends
		// only when the client disconnects (ctx done), so a momentary zero-pod gap mid-rollout no
		// longer tears the stream down.
		go superviseLogStreams(r.Context(), store, ns, kind, name, container, timestamps, tail, canReadPodLogs, lines, gone)
	} else {
		// One-shot: resolve the descendant pods once, dump each, and close when all are done.
		pods, _ := podsForResource(logSnapshot(store, ns, canReadPodLogs), kind, name)
		var wg sync.WaitGroup
		for _, pod := range pods {
			wg.Add(1)
			go func(pod *corev1.Pod) {
				defer wg.Done()
				streamPodLogs(r.Context(), store.Client(), pod, container, false, previous, timestamps, tail, lines)
			}(pod)
		}
		go func() { wg.Wait(); close(lines) }()
	}

	heartbeat := time.NewTicker(sseHeartbeatInterval)
	defer heartbeat.Stop()
	for {
		select {
		case <-r.Context().Done():
			return
		case ll, ok := <-lines:
			if !ok {
				// Only the one-shot path closes `lines` (follow's supervisor never does). The dump is
				// finished — tell the client so a `previous` request that produced nothing renders a
				// terminal "no previous logs" state instead of an indefinite "waiting…" (a crashed
				// container that wrote nothing before exiting is exactly the CrashLoop triage path).
				// Then hold the connection open (idle) so the browser's EventSource doesn't
				// auto-reconnect and re-dump. Closing the request ends it.
				if !writeSSE(w, "done", struct{}{}) {
					return
				}
				flusher.Flush()
				lines = nil
				continue
			}
			if !writeSSE(w, "log", ll) {
				return
			}
			flusher.Flush()
		case <-gone:
			// The tailed resource was deleted: tell the client so the viewer renders a terminal
			// state instead of "waiting…" forever. Connection stays open — a same-name re-create
			// (a rerun Job) resumes streaming and new lines supersede the notice.
			if !writeSSE(w, "gone", struct{}{}) {
				return
			}
			flusher.Flush()
		case <-heartbeat.C:
			// Keep the connection open through proxies even while idle (e.g. no pods yet).
			if !writeHeartbeat(w) {
				return
			}
			flusher.Flush()
		}
	}
}

// logResolveInterval is how often a follow stream re-resolves its descendant pods. A package var so
// tests can shorten it.
var logResolveInterval = 3 * time.Second

type drainMark struct {
	terminal bool
	gen      int32
}

// logResume records what one container's follow stream delivered: the newest kubelet timestamp and how
// many times each line text appeared at it. A re-attach re-sends the tail, so the next stream drops
// lines stamped earlier, and at that timestamp drops each text only as often as it was delivered.
// Matching texts rather than counting lines keeps a new line that happens to share the timestamp.
type logResume struct {
	stamp time.Time
	lines map[[sha256.Size]byte]int
}

// pruneLogResumes drops the records of pods the follow no longer resolves, so a long workload follow
// does not keep the last lines of every pod it has seen. A running stream keeps its record.
func pruneLogResumes(resumes map[string]*logResume, streaming, presentUIDs map[string]bool) {
	for key := range resumes {
		uid, _, _ := strings.Cut(key, "/")
		if !presentUIDs[uid] && !streaming[key] {
			delete(resumes, key)
		}
	}
}

// superviseLogStreams keeps a follow stream's per-container streamers in sync with the resource's
// live descendant pods. It re-resolves on a short interval and starts a streamer for any target not
// already being followed, so pods created mid-rollout (a new ReplicaSet's pods, a restarted
// StatefulSet member) join the merged stream without the client reconnecting. Each streamer removes
// itself when its target's log ends. Runs until ctx is cancelled; never closes out. When the RESOURCE
// itself disappears from the snapshot (deleted while tailing), it signals `gone` once per transition
// — a zero-pod gap with the resource still present stays silent (the mid-rollout tolerance) — so the
// viewer can say "stream ended" instead of "waiting for log output…" forever.
func superviseLogStreams(ctx context.Context, store Store, ns, kind, name, container string, timestamps bool, tail *int64, canReadPodLogs func(string) bool, out chan<- logLine, gone chan<- struct{}) {
	var mu sync.Mutex
	streaming := make(map[string]bool)
	drained := make(map[string]drainMark)
	resumes := make(map[string]*logResume)

	wasGone := false
	resolve := func() {
		pods, rootExists := podsForResource(logSnapshot(store, ns, canReadPodLogs), kind, name)
		presentUIDs := make(map[string]bool, len(pods))
		for _, pod := range pods {
			presentUIDs[string(pod.UID)] = true
		}
		mu.Lock()
		pruneLogResumes(resumes, streaming, presentUIDs)
		mu.Unlock()
		if !rootExists {
			if !wasGone && gone != nil {
				wasGone = true
				select {
				case gone <- struct{}{}:
				default:
				}
			}
			return
		}
		wasGone = false
		for _, pod := range pods {
			terminalAtAttach := pod.Status.Phase == corev1.PodSucceeded || pod.Status.Phase == corev1.PodFailed
			for _, target := range targetContainers(pod, container) {
				key := logStreamKey(pod, target)
				status, hasStatus := logContainerStatus(pod, target)
				generationAtAttach := status.RestartCount
				generationDrainAtAttach := hasStatus && (status.State.Waiting != nil || status.State.Terminated != nil)
				mu.Lock()
				mark, wasDrained := drained[key]
				// A permanently finished pod cannot produce another log, while a non-running container
				// at the same generation is still exposing the backoff dump already read. Running,
				// missing, and changed statuses stay eligible because a cached snapshot can otherwise
				// freeze the tail after a clean-but-premature EOF. RestartCount can reset after node-state
				// loss, leaving a residual risk that a stale generation-zero mark skips one fresh attempt.
				generationStillDrained := wasDrained && generationDrainAtAttach &&
					status.RestartCount == mark.gen
				if streaming[key] || (wasDrained && mark.terminal) || generationStillDrained {
					mu.Unlock()
					continue
				}
				streaming[key] = true
				resume := resumes[key]
				if resume == nil {
					resume = &logResume{}
					resumes[key] = resume
				}
				mu.Unlock()
				go func(pod *corev1.Pod, container, key string, terminalAtAttach, generationDrainAtAttach bool, generationAtAttach int32) {
					opened, cleanEOF := streamContainerLogs(ctx, store.Client(), pod, container, true, false, timestamps, tail, resume, out)
					mu.Lock()
					if opened && cleanEOF {
						// Phase is the only reliable finality signal when an API-legal terminal pod omits
						// container statuses, so it remains a permanent belt around generation tracking.
						if terminalAtAttach {
							drained[key] = drainMark{terminal: true}
							delete(resumes, key)
						} else if generationDrainAtAttach {
							// A stopped generation cannot gain bytes until kubelet creates its replacement,
							// while a running or status-less clean EOF may only be a dropped live tail.
							drained[key] = drainMark{gen: generationAtAttach}
						}
					}
					delete(streaming, key)
					mu.Unlock()
				}(pod, target, key, terminalAtAttach, generationDrainAtAttach, generationAtAttach)
			}
		}
	}

	resolve() // attach immediately; don't wait a full interval for the first lines
	ticker := time.NewTicker(logResolveInterval)
	defer ticker.Stop()
	for {
		select {
		case <-ctx.Done():
			return
		case <-ticker.C:
			resolve()
		}
	}
}

func logContainerStatus(pod *corev1.Pod, container string) (corev1.ContainerStatus, bool) {
	for _, statuses := range [][]corev1.ContainerStatus{pod.Status.ContainerStatuses, pod.Status.InitContainerStatuses, pod.Status.EphemeralContainerStatuses} {
		for _, status := range statuses {
			if status.Name == container {
				return status, true
			}
		}
	}
	return corev1.ContainerStatus{}, false
}

func logStreamKey(pod *corev1.Pod, container string) string {
	return string(pod.UID) + "/" + container
}

// logSnapshot returns the objects pod resolution runs over. For a namespace that is the namespace's
// own snapshot; for the cluster scope it merges in every pod cluster-wide, because a cluster-scoped
// root's descendant pods (a control-plane Node's static pods, whose ownerReferences point at the
// Node) are namespaced and therefore absent from the cluster-scope snapshot — without them the Node's
// Logs tab waited on "no pods" forever even though the displayed graph promised them. Each rode-along
// pod is gated by canReadPodLogs(pod.Namespace) so the cluster-scope route can't read logs a
// namespace-scoped policy denies (the request was authorized only against the cluster scope).
func logSnapshot(store Store, ns string, canReadPodLogs func(string) bool) []runtime.Object {
	snap := store.SnapshotNamespace(ns)
	if ns != ClusterScopeNamespace {
		return snap
	}
	for _, obj := range graph.AsTypedSlice(authorizedLogSourcePods(store.SnapshotNodesAndPods(), canReadPodLogs)) {
		if _, ok := obj.(*corev1.Pod); ok {
			snap = append(snap, obj)
		}
	}
	return snap
}

// podsForResource returns the pods whose logs represent the given resource: the pod itself if kind is
// Pod, otherwise every pod reachable through ownerReferences. It builds with BuildForLogs so a
// COMPLETED run's pods are reachable — a finished Job/CronJob/Workflow has nothing but completed pods,
// and excluding them (as the displayed graph does) made its Logs tab silently empty. The second
// return distinguishes "resource gone" from "resource exists, zero pods right now" (a mid-rollout
// gap) — the supervisor reports the former to the client, never the latter.
func podsForResource(objs []runtime.Object, kind, name string) ([]*corev1.Pod, bool) {
	// Snapshots arrive as *unstructured.Unstructured from the dynamic-informer store. Convert
	// known kinds (Pod included) so the type assertion below works regardless of input shape.
	objs = graph.AsTypedSlice(objs)
	g := graph.BuildForLogs(objs)
	rootID := g.NodeID(kind, name)
	if rootID == "" {
		return nil, false
	}
	want := make(map[graph.PodIdentity]bool)
	for _, p := range g.DescendantPods(rootID) {
		want[p] = true
	}
	var pods []*corev1.Pod
	for _, obj := range objs {
		if p, ok := obj.(*corev1.Pod); ok && want[graph.PodIdentity{Namespace: p.Namespace, Name: p.Name}] {
			pods = append(pods, p)
		}
	}
	return pods, true
}

// streamPodLogs follows one pod's logs, sending each line (tagged with the pod name) to out until
// the stream ends or ctx is cancelled. A pod that fails to open is skipped, not fatal, so one bad
// pod never aborts the rest of an aggregate.
func streamPodLogs(ctx context.Context, client kubernetes.Interface, pod *corev1.Pod, container string, follow, previous, timestamps bool, tail *int64, out chan<- logLine) {
	containers := targetContainers(pod, container)
	if len(containers) == 1 {
		streamContainerLogs(ctx, client, pod, containers[0], follow, previous, timestamps, tail, nil, out)
		return
	}
	// The client timestamp-orders the shared channel so init and ephemeral output interleave with app logs.
	var wg sync.WaitGroup
	for _, target := range containers {
		wg.Add(1)
		go func(container string) {
			defer wg.Done()
			streamContainerLogs(ctx, client, pod, container, follow, previous, timestamps, tail, nil, out)
		}(target)
	}
	wg.Wait()
}

func targetContainers(pod *corev1.Pod, container string) []string {
	if container != allContainers {
		if container == "" {
			container = defaultLogContainer(pod)
		}
		return []string{container}
	}
	containers := make([]string, 0, len(pod.Spec.InitContainers)+len(pod.Spec.Containers)+len(pod.Spec.EphemeralContainers))
	for _, ct := range pod.Spec.InitContainers {
		containers = append(containers, ct.Name)
	}
	for _, ct := range pod.Spec.Containers {
		containers = append(containers, ct.Name)
	}
	for _, ct := range pod.Spec.EphemeralContainers {
		containers = append(containers, ct.Name)
	}
	return containers
}

// streamContainerLogs follows one container of one pod, tagging each line with both names so the client
// can label by pod (aggregated workload) or by container (a single pod's merged all-container view).
func streamContainerLogs(ctx context.Context, client kubernetes.Interface, pod *corev1.Pod, container string, follow, previous, timestamps bool, tail *int64, resume *logResume, out chan<- logLine) (opened, cleanEOF bool) {
	// Resume filtering needs kubelet stamps even when the client hides timestamps.
	opts := &corev1.PodLogOptions{Container: container, Follow: follow, Previous: previous, Timestamps: timestamps || resume != nil}
	if tail != nil {
		opts.TailLines = tail
	}
	stream, err := client.CoreV1().Pods(pod.Namespace).GetLogs(pod.Name, opts).Stream(ctx)
	if err != nil {
		return false, false
	}
	defer stream.Close()
	return true, scanLogStream(ctx, stream, pod, container, timestamps, resume, out)
}

// scanLogStream reads lines from an opened pod-log stream, tagging each with the pod and container
// names, until the stream ends or ctx is cancelled. Split from streamContainerLogs so the read loop
// and its end-of-stream reporting are testable over a plain io.Reader.
func scanLogStream(ctx context.Context, rc io.Reader, pod *corev1.Pod, container string, timestamps bool, resume *logResume, out chan<- logLine) (cleanEOF bool) {
	var previous time.Time
	var remaining map[[sha256.Size]byte]int
	if resume != nil {
		previous = resume.stamp
		remaining = maps.Clone(resume.lines)
	}
	const maxLogLine = 1 << 20
	scanner := bufio.NewScanner(rc)
	scanner.Buffer(make([]byte, 64<<10), maxLogLine+2)
	var more bool
	scanner.Split(func(data []byte, atEOF bool) (int, []byte, error) {
		// Leave room for CRLF so a delimiter at the display limit isn't mistaken for content.
		more = len(data) == maxLogLine+2 && bytes.IndexByte(data, '\n') < 0
		if more {
			return maxLogLine, data[:maxLogLine], nil
		}
		return bufio.ScanLines(data, atEOF)
	})
	for scanner.Scan() {
		raw := scanner.Text()
		ll := logLine{Pod: pod.Name, Container: container, Line: raw}
		var stamp time.Time
		if timestamps || resume != nil {
			ll.Time, ll.Line, stamp = splitLogTimestamp(raw)
		}
		stamped := ll.Time != ""
		var key [sha256.Size]byte
		bodyOffset := len(raw) - len(ll.Line)
		digest := sha256.New()
		if resume != nil && stamped {
			digest.Write(scanner.Bytes()[bodyOffset:])
		}
		if more || len(raw) > maxLogLine {
			ll.Line = strings.ToValidUTF8(ll.Line[:max(0, maxLogLine-bodyOffset)], "") + " [truncated]"
		}
		// Replays at the same timestamp may differ only in the discarded suffix.
		for more && scanner.Scan() {
			if ctx.Err() != nil {
				return false
			}
			if resume != nil && stamped {
				digest.Write(scanner.Bytes())
			}
		}
		if resume != nil && stamped {
			digest.Sum(key[:0])
		}
		if remaining != nil && stamped {
			if stamp.Before(previous) {
				continue
			}
			if stamp.Equal(previous) && remaining[key] > 0 {
				remaining[key]--
				continue
			}
		}
		if !timestamps {
			ll.Time = ""
		}
		select {
		case out <- ll:
			if resume != nil && stamped {
				if resume.lines == nil || stamp.After(resume.stamp) {
					resume.stamp = stamp
					if resume.lines == nil {
						resume.lines = make(map[[sha256.Size]byte]int)
					}
					clear(resume.lines)
				}
				if stamp.Equal(resume.stamp) {
					resume.lines[key]++
				}
			}
		case <-ctx.Done():
			return false
		}
	}
	// Closing the viewer cancels the body read; only transport failures warrant a warning.
	err := scanner.Err()
	if err != nil && ctx.Err() == nil && !errors.Is(err, context.Canceled) {
		slog.Warn("log stream ended early", "namespace", pod.Namespace, "pod", pod.Name, "container", container, "err", err)
	}
	return err == nil && ctx.Err() == nil
}

// defaultLogContainer picks which container's logs to show when the request names none. An empty
// container errors on a multi-container pod, so a default is required. It prefers a container named
// "main" — the Argo Workflows convention for the step that does the actual work, which sits BEHIND a
// `wait`/executor sidecar listed first; defaulting to the first container showed only executor noise
// for a workflow pod (the exact logs an operator opens a failed run to read are in `main`). For an
// ordinary app+sidecar pod (no `main`), it falls back to the first container, the app by convention.
func defaultLogContainer(pod *corev1.Pod) string {
	for _, ct := range pod.Spec.Containers {
		if ct.Name == "main" {
			return ct.Name
		}
	}
	if len(pod.Spec.Containers) > 0 {
		return pod.Spec.Containers[0].Name
	}
	return ""
}

// splitLogTimestamp separates the kubelet timestamp prefix ("<RFC3339Nano> message") from the
// message. It returns ("", line, time.Time{}) unchanged when the first token isn't a timestamp, so a stray line
// without the prefix is never mangled.
func splitLogTimestamp(line string) (ts, msg string, stamp time.Time) {
	tok, rest, ok := strings.Cut(line, " ")
	if !ok {
		return "", line, time.Time{}
	}
	parsed, err := time.Parse(time.RFC3339Nano, tok)
	if err != nil {
		return "", line, time.Time{}
	}
	return tok, rest, parsed
}

func parseTail(s string) *int64 {
	if s == "" {
		return nil
	}
	// ParseInt rejects trailing garbage ("12x") and hex/whitespace that fmt.Sscan would silently
	// accept — a malformed tailLines should fall back to the default, not a half-parsed count.
	n, err := strconv.ParseInt(s, 10, 64)
	if err != nil || n < 0 {
		return nil
	}
	return &n
}
