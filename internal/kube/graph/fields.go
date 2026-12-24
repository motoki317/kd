package graph

import (
	"fmt"
	"strings"
	"time"

	appsv1 "k8s.io/api/apps/v1"
	batchv1 "k8s.io/api/batch/v1"
	corev1 "k8s.io/api/core/v1"
	"k8s.io/apimachinery/pkg/runtime"
)

// podRestarts counts init containers, because a pod in an init crash loop has no app container restarts.
func podRestarts(obj runtime.Object) int32 {
	p, ok := obj.(*corev1.Pod)
	if !ok {
		return 0
	}
	var n int32
	for _, cs := range p.Status.InitContainerStatuses {
		n += cs.RestartCount
	}
	for _, cs := range p.Status.ContainerStatuses {
		n += cs.RestartCount
	}
	return n
}

func containerNames(obj runtime.Object) []string {
	p, ok := obj.(*corev1.Pod)
	if !ok {
		return nil
	}
	names := make([]string, 0, len(p.Spec.Containers))
	for _, c := range p.Spec.Containers {
		names = append(names, c.Name)
	}
	return names
}

func initContainerNames(obj runtime.Object) []string {
	p, ok := obj.(*corev1.Pod)
	if !ok || len(p.Spec.InitContainers) == 0 {
		return nil
	}
	names := make([]string, 0, len(p.Spec.InitContainers))
	for _, c := range p.Spec.InitContainers {
		names = append(names, c.Name)
	}
	return names
}

func ephemeralContainerNames(obj runtime.Object) []string {
	p, ok := obj.(*corev1.Pod)
	if !ok || len(p.Spec.EphemeralContainers) == 0 {
		return nil
	}
	names := make([]string, 0, len(p.Spec.EphemeralContainers))
	for _, c := range p.Spec.EphemeralContainers {
		names = append(names, c.Name)
	}
	return names
}

func containerStatuses(obj runtime.Object) []ContainerStatus {
	p, ok := obj.(*corev1.Pod)
	if !ok {
		return nil
	}
	resources := map[string]corev1.ResourceRequirements{}
	images := map[string]string{}
	sidecars := map[string]bool{}
	for _, c := range p.Spec.InitContainers {
		resources[c.Name] = c.Resources
		images[c.Name] = c.Image
		sidecars[c.Name] = isSidecar(c)
	}
	for _, c := range p.Spec.Containers {
		resources[c.Name] = c.Resources
		images[c.Name] = c.Image
	}
	for _, c := range p.Spec.EphemeralContainers {
		images[c.Name] = c.Image
	}
	out := make([]ContainerStatus, 0, len(p.Status.InitContainerStatuses)+len(p.Status.ContainerStatuses)+len(p.Status.EphemeralContainerStatuses))
	for _, cs := range statusesInSpecOrder(p.Status.InitContainerStatuses, initContainerNames(p)) {
		st := containerStat(cs, true, resources[cs.Name], images[cs.Name])
		st.Sidecar = sidecars[cs.Name]
		out = append(out, st)
	}
	for _, cs := range statusesInSpecOrder(p.Status.ContainerStatuses, containerNames(p)) {
		out = append(out, containerStat(cs, false, resources[cs.Name], images[cs.Name]))
	}
	for _, cs := range statusesInSpecOrder(p.Status.EphemeralContainerStatuses, ephemeralContainerNames(p)) {
		st := containerStat(cs, false, corev1.ResourceRequirements{}, images[cs.Name])
		st.Ephemeral = true
		out = append(out, st)
	}
	if len(out) == 0 {
		return nil
	}
	return out
}

func statusesInSpecOrder(statuses []corev1.ContainerStatus, names []string) []corev1.ContainerStatus {
	byName := make(map[string]corev1.ContainerStatus, len(statuses))
	for _, cs := range statuses {
		byName[cs.Name] = cs
	}
	ordered := make([]corev1.ContainerStatus, 0, len(statuses))
	for _, name := range names {
		if cs, ok := byName[name]; ok {
			ordered = append(ordered, cs)
			delete(byName, name)
		}
	}
	for _, cs := range statuses {
		if _, unmatched := byName[cs.Name]; unmatched {
			ordered = append(ordered, cs)
		}
	}
	return ordered
}

func containerStat(cs corev1.ContainerStatus, init bool, res corev1.ResourceRequirements, specImage string) ContainerStatus {
	// A Terminated state already shows its exit, and in a crash loop the previous exit is the same.
	last := ""
	if cs.State.Terminated == nil {
		last = lastTerminatedString(cs.LastTerminationState)
	}
	// status.Image can be another tag of the same digest that the node already had, so prefer the spec.
	image := specImage
	if image == "" {
		image = cs.Image
	}
	st := ContainerStatus{Name: cs.Name, Ready: cs.Ready, Restarts: cs.RestartCount, State: containerStateString(cs.State), Init: init, Image: image, LastTerminated: last}
	if cpu, ok := res.Limits[corev1.ResourceCPU]; ok {
		st.CPULimitMilli = cpu.MilliValue()
	}
	if mem, ok := res.Limits[corev1.ResourceMemory]; ok {
		st.MemLimitBytes = mem.Value()
	}
	if cpu, ok := res.Requests[corev1.ResourceCPU]; ok {
		st.CPURequestMilli = cpu.MilliValue()
	}
	if mem, ok := res.Requests[corev1.ResourceMemory]; ok {
		st.MemRequestBytes = mem.Value()
	}
	// Unlike LastTerminated, set this in every state, because it dates the restart count.
	if t := cs.LastTerminationState.Terminated; t != nil && !t.FinishedAt.IsZero() {
		st.LastRestartAt = t.FinishedAt.UTC().Format(time.RFC3339)
	}
	return st
}

func terminatedDetail(t *corev1.ContainerStateTerminated) string {
	if t == nil || (t.Reason == "" && t.ExitCode == 0) {
		return ""
	}
	switch {
	case t.Reason != "" && t.ExitCode != 0:
		return fmt.Sprintf("%s (exit %d)", t.Reason, t.ExitCode)
	case t.Reason != "":
		return t.Reason
	default:
		return fmt.Sprintf("exit %d", t.ExitCode)
	}
}

func lastTerminatedString(s corev1.ContainerState) string {
	return terminatedDetail(s.Terminated)
}

// containerStateString drops the message of CrashLoopBackOff, which holds only the delay and pod UID.
func containerStateString(s corev1.ContainerState) string {
	switch {
	case s.Running != nil:
		return "Running"
	case s.Waiting != nil:
		if s.Waiting.Reason != "" {
			if s.Waiting.Message != "" && s.Waiting.Reason != "CrashLoopBackOff" {
				return "Waiting: " + s.Waiting.Reason + " — " + truncateRunes(s.Waiting.Message, 200)
			}
			return "Waiting: " + s.Waiting.Reason
		}
		return "Waiting"
	case s.Terminated != nil:
		if d := terminatedDetail(s.Terminated); d != "" {
			return "Terminated: " + d
		}
		return "Terminated"
	default:
		return "Unknown"
	}
}

func containerImages(obj runtime.Object) []string {
	spec := podSpecOf(obj)
	if spec == nil {
		return nil
	}
	var images []string
	seen := map[string]bool{}
	for _, c := range spec.Containers {
		if c.Image != "" && !seen[c.Image] {
			seen[c.Image] = true
			images = append(images, c.Image)
		}
	}
	return images
}

func podSpecOf(obj runtime.Object) *corev1.PodSpec {
	switch o := obj.(type) {
	case *corev1.Pod:
		return &o.Spec
	case *appsv1.Deployment:
		return &o.Spec.Template.Spec
	case *appsv1.ReplicaSet:
		return &o.Spec.Template.Spec
	case *appsv1.StatefulSet:
		return &o.Spec.Template.Spec
	case *appsv1.DaemonSet:
		return &o.Spec.Template.Spec
	case *batchv1.Job:
		return &o.Spec.Template.Spec
	case *batchv1.CronJob:
		return &o.Spec.JobTemplate.Spec.Template.Spec
	default:
		return nil
	}
}

func podHost(obj runtime.Object) string {
	if p, ok := obj.(*corev1.Pod); ok {
		return p.Spec.NodeName
	}
	return ""
}

// nodeCapacity uses allocatable, because that is what workloads can get.
func nodeCapacity(obj runtime.Object) string {
	n, ok := obj.(*corev1.Node)
	if !ok {
		return ""
	}
	alloc := n.Status.Allocatable
	cpu, mem, pods := alloc.Cpu(), alloc.Memory(), alloc.Pods()
	if cpu.IsZero() && mem.IsZero() {
		return "" // not reported yet
	}
	parts := []string{cpu.String() + " vCPU", humanizeBytes(mem.Value())}
	if !pods.IsZero() {
		parts = append(parts, pods.String()+" pods")
	}
	return strings.Join(parts, " · ")
}

func nodeTaints(obj runtime.Object) string {
	n, ok := obj.(*corev1.Node)
	if !ok || len(n.Spec.Taints) == 0 {
		return ""
	}
	parts := make([]string, 0, len(n.Spec.Taints))
	for _, t := range n.Spec.Taints {
		s := t.Key
		if t.Value != "" {
			s += "=" + t.Value
		}
		parts = append(parts, s+":"+string(t.Effect))
	}
	return strings.Join(parts, ", ")
}

func nodeAllocatable(obj runtime.Object) *Resources {
	n, ok := obj.(*corev1.Node)
	if !ok {
		return nil
	}
	return nodeResources(n.Status.Allocatable)
}

func nodeResources(rl corev1.ResourceList) *Resources {
	cpu, mem, pods := rl.Cpu(), rl.Memory(), rl.Pods()
	if cpu.IsZero() && mem.IsZero() {
		return nil // not reported yet
	}
	cpuMilli, memBytes, podCount := cpu.MilliValue(), mem.Value(), pods.Value()
	return &Resources{CPUMilli: &cpuMilli, MemBytes: &memBytes, Pods: &podCount}
}

// nodeTotalCapacity includes the reserved share, because actual usage can reach into it.
func nodeTotalCapacity(obj runtime.Object) *Resources {
	n, ok := obj.(*corev1.Node)
	if !ok {
		return nil
	}
	return nodeResources(n.Status.Capacity)
}

func podRequests(obj runtime.Object) *Resources {
	return podResources(obj, func(r corev1.ResourceRequirements) corev1.ResourceList { return r.Requests })
}

func podLimits(obj runtime.Object) *Resources {
	return podResources(obj, func(r corev1.ResourceRequirements) corev1.ResourceList { return r.Limits })
}

func isSidecar(c corev1.Container) bool {
	return c.RestartPolicy != nil && *c.RestartPolicy == corev1.ContainerRestartPolicyAlways
}

func podResources(obj runtime.Object, which func(corev1.ResourceRequirements) corev1.ResourceList) *Resources {
	p, ok := obj.(*corev1.Pod)
	if !ok {
		return nil
	}
	// Native sidecars run for the pod's whole life, so they count. The scheduler also takes a max() over
	// the other init containers, but then the drawer could not subtract a hidden container's bounds.
	containers := make([]corev1.Container, 0, len(p.Spec.Containers)+len(p.Spec.InitContainers))
	containers = append(containers, p.Spec.Containers...)
	for _, c := range p.Spec.InitContainers {
		if isSidecar(c) {
			containers = append(containers, c)
		}
	}
	cpuMilli, memBytes := sumContainerResource(containers, which)
	// Kubernetes uses a bound set on the whole pod instead of the sum over its containers.
	if p.Spec.Resources != nil {
		list := which(*p.Spec.Resources)
		if q, ok := list[corev1.ResourceCPU]; ok {
			cpuMilli = new(q.MilliValue())
		}
		if q, ok := list[corev1.ResourceMemory]; ok {
			memBytes = new(q.Value())
		}
	}
	if cpuMilli == nil && memBytes == nil {
		return nil
	}
	return &Resources{CPUMilli: cpuMilli, MemBytes: memBytes}
}

func sumContainerResource(containers []corev1.Container, which func(corev1.ResourceRequirements) corev1.ResourceList) (cpuMilli, memBytes *int64) {
	for _, c := range containers {
		list := which(c.Resources)
		if q, ok := list[corev1.ResourceCPU]; ok {
			v := q.MilliValue()
			cpuMilli = addInt64(cpuMilli, v)
		}
		if q, ok := list[corev1.ResourceMemory]; ok {
			v := q.Value()
			memBytes = addInt64(memBytes, v)
		}
	}
	return cpuMilli, memBytes
}

func addInt64(acc *int64, v int64) *int64 {
	if acc == nil {
		return &v
	}
	sum := *acc + v
	return &sum
}

func humanizeBytes(b int64) string {
	const unit = 1024
	if b < unit {
		return fmt.Sprintf("%dB", b)
	}
	div, exp := int64(unit), 0
	for n := b / unit; n >= unit; n /= unit {
		div *= unit
		exp++
	}
	return fmt.Sprintf("%.0f%ci", float64(b)/float64(div), "KMGTPE"[exp])
}
