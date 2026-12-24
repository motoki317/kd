package graph

import (
	"fmt"
	"strings"

	appsv1 "k8s.io/api/apps/v1"
	batchv1 "k8s.io/api/batch/v1"
	corev1 "k8s.io/api/core/v1"
	networkingv1 "k8s.io/api/networking/v1"
	policyv1 "k8s.io/api/policy/v1"
	metav1 "k8s.io/apimachinery/pkg/apis/meta/v1"
	"k8s.io/apimachinery/pkg/apis/meta/v1/unstructured"
	"k8s.io/apimachinery/pkg/runtime"
)

// statusSummary follows kubectl's STATUS column for the kinds that have one.
func statusSummary(obj runtime.Object) string {
	switch o := obj.(type) {
	case *corev1.Pod:
		return podStatusSummary(o)
	case *appsv1.Deployment:
		return deploymentStatus(o)
	case *appsv1.ReplicaSet:
		return fmt.Sprintf("%d/%d", o.Status.ReadyReplicas, desiredReplicas(o.Spec.Replicas))
	case *appsv1.StatefulSet:
		return fmt.Sprintf("%d/%d", o.Status.ReadyReplicas, desiredReplicas(o.Spec.Replicas))
	case *appsv1.DaemonSet:
		return fmt.Sprintf("%d/%d", o.Status.NumberReady, o.Status.DesiredNumberScheduled)
	case *corev1.Service:
		return string(o.Spec.Type)
	case *corev1.Node:
		return nodeStatusSummary(o)
	case *corev1.Namespace:
		return namespaceStatus(o)
	case *networkingv1.Ingress:
		return ingressStatus(o)
	case *corev1.PersistentVolumeClaim:
		return pvcStatus(o)
	case *corev1.PersistentVolume:
		return pvStatus(o)
	case *policyv1.PodDisruptionBudget:
		return pdbStatus(o)
	case *batchv1.Job:
		if o.Spec.Suspend != nil && *o.Spec.Suspend {
			return "Suspended"
		}
		completions := int32(1)
		if o.Spec.Completions != nil {
			completions = *o.Spec.Completions
		}
		return fmt.Sprintf("%d/%d", o.Status.Succeeded, completions)
	case *batchv1.CronJob:
		if o.Spec.Suspend != nil && *o.Spec.Suspend {
			return "Suspended"
		}
		return o.Spec.Schedule
	default:
		if s := crdSummary(obj); s != "" {
			return s
		}
		if s := priorityClassSummary(obj); s != "" {
			return s
		}
		if s := ingressClassSummary(obj); s != "" {
			return s
		}
		if s := storageClassSummary(obj); s != "" {
			return s
		}
		if s := traefikMiddlewareSummary(obj); s != "" {
			return s
		}
		if s := webhookConfigSummary(obj); s != "" {
			return s
		}
		if u, ok := obj.(*unstructured.Unstructured); ok {
			return crStatusSummary(u)
		}
		return ""
	}
}

// maxStatusMessage keeps a status of several KB out of the graph payload.
const maxStatusMessage = 300

// statusMessage explains an unhealthy resource. The kinds that it does not handle explain themselves in
// container statuses or events.
func statusMessage(obj runtime.Object, h Health) string {
	if h == HealthHealthy {
		return ""
	}
	var msg string
	switch o := obj.(type) {
	case *unstructured.Unstructured:
		msg, _, _ = unstructured.NestedString(o.Object, "status", "message")
		if leaf := argoWorkflowMessage(o); leaf != "" {
			msg = leaf
		} else if msg == "" {
			if o.GroupVersionKind().Group == "autoscaling" {
				msg = hpaConditionMessage(o)
			} else {
				msg = crConditionMessage(o)
			}
		}
	case *corev1.Pod:
		msg = blockingConditionMessage(o.Status.Conditions)
		// The kubelet writes the cause of an eviction to the pod-level message.
		if msg == "" && o.Status.Message != "" {
			msg = o.Status.Message
		}
		// A finalizer is what holds a deleted pod. Its unready containers are only a symptom.
		if o.DeletionTimestamp != nil && len(o.Finalizers) > 0 {
			msg = "Deleting — waiting for finalizer " + strings.Join(o.Finalizers, ", ") + " to be removed by its controller"
		}
	case *appsv1.Deployment:
		msg = deploymentProblemMessage(o)
	case *appsv1.ReplicaSet:
		for _, c := range o.Status.Conditions {
			if c.Type == appsv1.ReplicaSetReplicaFailure && c.Status == corev1.ConditionTrue {
				msg = c.Message
				break
			}
		}
	case *batchv1.Job:
		for _, c := range o.Status.Conditions {
			if c.Type == batchv1.JobFailed && c.Status == corev1.ConditionTrue && c.Message != "" {
				msg = c.Message
				break
			}
		}
	case *policyv1.PodDisruptionBudget:
		msg = pdbBlockMessage(o)
	case *corev1.PersistentVolume:
		// A Released volume keeps the reference to its deleted claim, which blocks every new claim.
		if o.Status.Phase == corev1.VolumeReleased && o.Spec.ClaimRef != nil {
			msg = fmt.Sprintf("Still references its deleted claim %s/%s — clear spec.claimRef to let a new claim bind, or delete the volume",
				o.Spec.ClaimRef.Namespace, o.Spec.ClaimRef.Name)
		}
	}
	return truncateRunes(strings.TrimSpace(msg), maxStatusMessage)
}

// blockingConditionMessage skips ContainersNotReady, because the status and the container cards already
// show it.
func blockingConditionMessage(conds []corev1.PodCondition) string {
	for _, c := range conds {
		if c.Status != corev1.ConditionTrue && c.Message != "" && c.Reason != "ContainersNotReady" {
			return c.Message
		}
	}
	return ""
}

// deploymentProblemMessage ranks the conditions, because their array order means nothing. ReplicaFailure
// names the creation error, and Available=False only repeats the replica count.
func deploymentProblemMessage(d *appsv1.Deployment) string {
	for _, c := range d.Status.Conditions {
		if c.Type == appsv1.DeploymentReplicaFailure && c.Status == corev1.ConditionTrue && c.Message != "" {
			return c.Message
		}
	}
	var availableMsg string
	for _, c := range d.Status.Conditions {
		if c.Type == appsv1.DeploymentReplicaFailure || c.Status != corev1.ConditionFalse || c.Message == "" {
			continue
		}
		if c.Type == appsv1.DeploymentAvailable {
			availableMsg = c.Message
			continue
		}
		return c.Message
	}
	return availableMsg
}

// pdbBlockMessage separates the reasons for zero allowed disruptions: InsufficientPods means that the
// workload is below its floor, and SyncFailed means that the controller could not evaluate the PDB.
func pdbBlockMessage(p *policyv1.PodDisruptionBudget) string {
	for _, c := range p.Status.Conditions {
		if c.Type == policyv1.DisruptionAllowedCondition && c.Status == metav1.ConditionFalse {
			if c.Message != "" {
				return c.Message
			}
			return c.Reason
		}
	}
	return ""
}

func truncateRunes(s string, max int) string {
	r := []rune(s)
	if len(r) <= max {
		return s
	}
	return string(r[:max-1]) + "…"
}

// podStatusSummary follows kubectl: the phase stays "Running" while a container crash-loops, so a
// container's reason comes first.
func podStatusSummary(p *corev1.Pod) string {
	if p.DeletionTimestamp != nil {
		return "Terminating"
	}
	for _, cs := range p.Status.InitContainerStatuses {
		if w := cs.State.Waiting; w != nil && isFailureReason(w.Reason) {
			return "Init:" + w.Reason
		}
		if t := cs.State.Terminated; t != nil && t.ExitCode != 0 && t.Reason != "" {
			return "Init:" + t.Reason
		}
	}
	for _, cs := range p.Status.ContainerStatuses {
		if w := cs.State.Waiting; w != nil && w.Reason != "" {
			return w.Reason
		}
	}
	for _, cs := range p.Status.ContainerStatuses {
		if t := cs.State.Terminated; t != nil && t.Reason != "" && t.Reason != "Completed" {
			return t.Reason
		}
	}
	if p.Status.Reason != "" {
		return p.Status.Reason // for example, Evicted or NodeAffinity
	}
	// An unschedulable pod has no container statuses, so its condition is the only explanation.
	if p.Status.Phase == corev1.PodPending {
		for _, c := range p.Status.Conditions {
			if c.Type == corev1.PodScheduled && c.Status == corev1.ConditionFalse && c.Reason != "" {
				return c.Reason
			}
		}
	}
	if p.Status.Phase == corev1.PodRunning {
		ready, total := 0, len(p.Status.ContainerStatuses)
		for _, cs := range p.Status.ContainerStatuses {
			if cs.Ready {
				ready++
			}
		}
		if total > 0 && ready < total {
			return fmt.Sprintf("Running %d/%d", ready, total)
		}
	}
	return string(p.Status.Phase)
}

// deploymentStatus names the states that the count hides: a failed rollout can still show "3/3".
func deploymentStatus(d *appsv1.Deployment) string {
	if d.Spec.Paused {
		return "Paused"
	}
	for _, c := range d.Status.Conditions {
		if c.Type == appsv1.DeploymentProgressing && c.Status == corev1.ConditionFalse && c.Reason == "ProgressDeadlineExceeded" {
			return "rollout failed"
		}
	}
	return fmt.Sprintf("%d/%d", d.Status.ReadyReplicas, desiredReplicas(d.Spec.Replicas))
}

// nodeStatusSummary follows kubectl, then adds the pressure or the NotReady reason that made the node
// Degraded.
func nodeStatusSummary(n *corev1.Node) string {
	ready := false
	var notReadyReason string
	var pressures []string
	for _, c := range n.Status.Conditions {
		switch c.Type {
		case corev1.NodeReady:
			ready = c.Status == corev1.ConditionTrue
			if !ready {
				notReadyReason = c.Reason
			}
		case corev1.NodeMemoryPressure, corev1.NodeDiskPressure, corev1.NodePIDPressure:
			if c.Status == corev1.ConditionTrue {
				pressures = append(pressures, string(c.Type))
			}
		}
	}
	status := "NotReady"
	if ready {
		status = "Ready"
	}
	if n.Spec.Unschedulable {
		status += ",SchedulingDisabled"
	}
	if ready && len(pressures) > 0 {
		status += " · " + strings.Join(pressures, ", ")
	} else if !ready && notReadyReason != "" {
		status += " · " + notReadyReason
	}
	return status
}

func ingressStatus(ing *networkingv1.Ingress) string {
	seen := map[string]bool{}
	var hosts []string
	for _, r := range ing.Spec.Rules {
		if r.Host != "" && !seen[r.Host] {
			seen[r.Host] = true
			hosts = append(hosts, r.Host)
		}
	}
	switch {
	case len(hosts) == 0:
		return "*"
	case len(hosts) == 1:
		return hosts[0]
	default:
		return fmt.Sprintf("%s +%d", hosts[0], len(hosts)-1)
	}
}

// pdbStatus shows a fraction only below the floor. A satisfied budget can exceed its floor, and
// "2/1 healthy" reads as impossible.
func pdbStatus(p *policyv1.PodDisruptionBudget) string {
	if p.Status.CurrentHealthy < p.Status.DesiredHealthy {
		return fmt.Sprintf("%d/%d healthy", p.Status.CurrentHealthy, p.Status.DesiredHealthy)
	}
	return fmt.Sprintf("%d healthy", p.Status.CurrentHealthy)
}

func pvcStatus(p *corev1.PersistentVolumeClaim) string {
	return phaseWithCapacity(string(p.Status.Phase), p.Status.Capacity)
}

func pvStatus(p *corev1.PersistentVolume) string {
	return phaseWithCapacity(string(p.Status.Phase), p.Spec.Capacity)
}

// An unbound claim reports zero capacity.
func phaseWithCapacity(phase string, capacity corev1.ResourceList) string {
	if phase == "" {
		return ""
	}
	if q, ok := capacity[corev1.ResourceStorage]; ok && !q.IsZero() {
		return phase + " " + q.String()
	}
	return phase
}
