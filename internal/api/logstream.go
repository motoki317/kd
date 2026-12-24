package api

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
	Pod       string `json:"pod"`
	Container string `json:"container,omitempty"`
	// Time is the kubelet's RFC 3339 timestamp, set only when the client asks for timestamps.
	Time string `json:"time,omitempty"`
	Line string `json:"line"`
}

// allContainers also includes init and ephemeral containers.
const allContainers = "__all__"

// handleResourceLogStream merges the logs of every pod under a workload into one stream.
func (a *API) handleResourceLogStream(w http.ResponseWriter, r *http.Request) {
	ns, name := r.PathValue("ns"), r.PathValue("name")
	id, ok := a.authorize(w, r, ns, "logs", "get")
	if !ok {
		return
	}
	// The request was authorized for ns only, but the cluster scope also reaches pods in other namespaces.
	// Check each pod against its own namespace, or a logs deny could be bypassed.
	canReadPodLogs := func(podNS string) bool {
		return a.enforcer.Enforce(id.User, id.Groups, podNS, "logs", "get")
	}
	store, ok := a.resolveStore(w, r, "logs")
	if !ok {
		return
	}
	kind, _, ok := resolveKind(w, r, store)
	if !ok {
		return
	}
	flusher := prepareSSE(w)
	if flusher == nil {
		return
	}

	container := r.URL.Query().Get("container")
	tail := parseTail(r.URL.Query().Get("tailLines"))
	// A terminated container cannot be followed, so previous is a one-shot dump.
	previous := r.URL.Query().Get("previous") == "true"
	follow := !previous && r.URL.Query().Get("follow") != "false"
	timestamps := r.URL.Query().Get("timestamps") == "true"

	flusher.Flush() // send the headers even when there is no line yet

	// This loop is the only writer to w.
	lines := make(chan logLine, 64)
	gone := make(chan struct{}, 1)
	if follow {
		// The supervisor never closes lines, so a moment without pods during a rollout does not end the stream.
		go superviseLogStreams(r.Context(), store, ns, kind.String(), name, container, timestamps, tail, canReadPodLogs, lines, gone)
	} else {
		pods, _ := podsForResource(logSnapshot(store, ns, canReadPodLogs), objectNamespace(ns), kind.String(), name)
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
				// The client needs "done" to show that a dump was empty. Keep the connection open, because
				// EventSource would reconnect and repeat the dump.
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
			// Keep the connection open: a new object with the same name resumes the stream.
			if !writeSSE(w, "gone", struct{}{}) {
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

// A variable so that tests can shorten it.
var logResolveInterval = 3 * time.Second

type drainMark struct {
	terminal bool
	gen      int32
}

// logResume records the newest delivered timestamp and how often each text appeared at it. A reopened
// stream repeats the tail, and matching by text keeps a new line that shares the timestamp.
type logResume struct {
	stamp time.Time
	lines map[[sha256.Size]byte]int
}

// Without pruning, a long follow would keep a record of every pod it has seen.
func pruneLogResumes(resumes map[string]*logResume, streaming, presentUIDs map[string]bool) {
	for key := range resumes {
		uid, _, _ := strings.Cut(key, "/")
		if !presentUIDs[uid] && !streaming[key] {
			delete(resumes, key)
		}
	}
}

// superviseLogStreams resolves the pods again on an interval, so that pods created during a rollout join
// the stream. It signals gone once each time the resource itself disappears, not when it has no pods.
func superviseLogStreams(ctx context.Context, store Store, ns, kind, name, container string, timestamps bool, tail *int64, canReadPodLogs func(string) bool, out chan<- logLine, gone chan<- struct{}) {
	var mu sync.Mutex
	streaming := make(map[string]bool)
	drained := make(map[string]drainMark)
	resumes := make(map[string]*logResume)

	wasGone := false
	resolve := func() {
		pods, rootExists := podsForResource(logSnapshot(store, ns, canReadPodLogs), objectNamespace(ns), kind, name)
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
				// Reopen a stream that may still grow, because a clean EOF can also be a dropped connection.
				// RestartCount can reset after the node loses its state, which can skip one restarted container.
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
						// A terminal pod may have no container statuses, so its phase must be enough.
						if terminalAtAttach {
							drained[key] = drainMark{terminal: true}
							delete(resumes, key)
						} else if generationDrainAtAttach {
							// A stopped container adds nothing, but a running one may only have lost its connection.
							drained[key] = drainMark{gen: generationAtAttach}
						}
					}
					delete(streaming, key)
					mu.Unlock()
				}(pod, target, key, terminalAtAttach, generationDrainAtAttach, generationAtAttach)
			}
		}
	}

	resolve()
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

// logSnapshot adds the pods of all namespaces to the cluster scope, because a Node owns its static pods.
// canReadPodLogs must gate each one: the request was authorized for the cluster scope only.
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

// podsForResource uses BuildForLogs because the displayed graph omits completed pods, which are all that
// a finished Job has. The bool is false when the resource itself is gone.
func podsForResource(objs []runtime.Object, namespace, kind, name string) ([]*corev1.Pod, bool) {
	// The cache holds unstructured pods, but the type assertion below needs typed ones.
	objs = graph.AsTypedSlice(objs)
	g := graph.BuildForLogs(objs)
	rootID := g.NodeID(namespace, kind, name)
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

// streamPodLogs skips a container whose log fails to open, so that the others still stream.
func streamPodLogs(ctx context.Context, client kubernetes.Interface, pod *corev1.Pod, container string, follow, previous, timestamps bool, tail *int64, out chan<- logLine) {
	containers := targetContainers(pod, container)
	if len(containers) == 1 {
		streamContainerLogs(ctx, client, pod, containers[0], follow, previous, timestamps, tail, nil, out)
		return
	}
	// Lines of different containers interleave here; the client orders them by timestamp.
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
		// Leave room for CRLF, so that a line break at the limit does not count as content.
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
		// Lines with the same timestamp may differ only in the truncated part.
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
	// A closed viewer cancels the read, which is not worth a warning.
	err := scanner.Err()
	if err != nil && ctx.Err() == nil && !errors.Is(err, context.Canceled) {
		slog.Warn("log stream ended early", "namespace", pod.Namespace, "pod", pod.Name, "container", container, "err", err)
	}
	return err == nil && ctx.Err() == nil
}

// The API rejects an empty container name for a multi-container pod. Argo Workflows runs the real work in
// "main", which is not the first container.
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

// A line without a timestamp prefix is returned unchanged.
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
	// fmt.Sscan would accept "12x" as 12.
	n, err := strconv.ParseInt(s, 10, 64)
	if err != nil || n < 0 {
		return nil
	}
	return &n
}
