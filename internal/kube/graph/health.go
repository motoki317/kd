package graph

import (
	appsv1 "k8s.io/api/apps/v1"
	batchv1 "k8s.io/api/batch/v1"
	corev1 "k8s.io/api/core/v1"
	policyv1 "k8s.io/api/policy/v1"
	"k8s.io/apimachinery/pkg/apis/meta/v1/unstructured"
	"k8s.io/apimachinery/pkg/runtime"
)

// health treats a kind without runtime health, such as ConfigMap, as Healthy.
func health(obj runtime.Object) Health {
	switch o := obj.(type) {
	case *corev1.Pod:
		return podHealth(o)
	case *appsv1.Deployment:
		return deploymentHealth(o)
	case *appsv1.ReplicaSet:
		return replicaSetHealth(o)
	case *appsv1.StatefulSet:
		return statefulSetHealth(o)
	case *appsv1.DaemonSet:
		return daemonSetHealth(o)
	case *batchv1.Job:
		return jobHealth(o)
	case *batchv1.CronJob:
		if o.Spec.Suspend != nil && *o.Spec.Suspend {
			return HealthSuspended
		}
		return HealthHealthy
	case *corev1.Node:
		return nodeHealth(o)
	case *corev1.Namespace:
		return namespaceHealth(o)
	case *corev1.PersistentVolumeClaim:
		return pvcHealth(o)
	case *corev1.PersistentVolume:
		return pvHealth(o)
	case *policyv1.PodDisruptionBudget:
		return pdbHealth(o)
	case *unstructured.Unstructured:
		return crHealth(o)
	default:
		return HealthHealthy
	}
}

// namespaceHealth does not hide Terminating, because a finalizer can block a namespace there forever.
func namespaceHealth(n *corev1.Namespace) Health {
	if n.Status.Phase == corev1.NamespaceTerminating || n.DeletionTimestamp != nil {
		return HealthProgressing
	}
	return HealthHealthy
}

func namespaceStatus(n *corev1.Namespace) string {
	if n.Status.Phase == corev1.NamespaceTerminating || n.DeletionTimestamp != nil {
		return "Terminating"
	}
	return ""
}

// pvHealth splits Released by reclaim policy. With Delete, the controller removes the volume soon. With
// Retain, it waits until an operator clears claimRef or deletes it.
func pvHealth(p *corev1.PersistentVolume) Health {
	switch p.Status.Phase {
	case corev1.VolumeAvailable, corev1.VolumeBound:
		return HealthHealthy
	case corev1.VolumeReleased:
		if p.Spec.PersistentVolumeReclaimPolicy == corev1.PersistentVolumeReclaimRetain {
			return HealthSuspended
		}
		return HealthProgressing
	case corev1.VolumeFailed:
		return HealthDegraded
	default:
		return HealthUnknown
	}
}

func pvcHealth(p *corev1.PersistentVolumeClaim) Health {
	switch p.Status.Phase {
	case corev1.ClaimBound:
		return HealthHealthy
	case corev1.ClaimPending:
		return HealthProgressing
	case corev1.ClaimLost:
		return HealthDegraded
	default:
		return HealthUnknown
	}
}

// pdbHealth ignores the DisruptionAllowed condition, which can be False while the workload is fine:
// for example, SyncFailed when the pods' controller has no scale subresource.
func pdbHealth(p *policyv1.PodDisruptionBudget) Health {
	if p.Status.CurrentHealthy < p.Status.DesiredHealthy {
		return HealthDegraded
	}
	return HealthHealthy
}

// nodeHealth shows a cordoned node as Suspended because the hold is intentional. A real fault wins.
func nodeHealth(n *corev1.Node) Health {
	ready := false
	for _, c := range n.Status.Conditions {
		switch c.Type {
		case corev1.NodeReady:
			ready = c.Status == corev1.ConditionTrue
		case corev1.NodeMemoryPressure, corev1.NodeDiskPressure, corev1.NodePIDPressure:
			if c.Status == corev1.ConditionTrue {
				return HealthDegraded
			}
		}
	}
	if !ready {
		return HealthDegraded
	}
	if n.Spec.Unschedulable {
		return HealthSuspended
	}
	return HealthHealthy
}

func podHealth(p *corev1.Pod) Health {
	// An Argo Workflow step pod can be Succeeded with a failed main container. The Workflow reports that
	// failure.
	if p.Status.Phase == corev1.PodSucceeded {
		return HealthHealthy
	}
	for _, cs := range p.Status.InitContainerStatuses {
		if containerFailing(cs) {
			return HealthDegraded
		}
	}
	for _, cs := range p.Status.ContainerStatuses {
		if containerFailing(cs) {
			return HealthDegraded
		}
	}
	switch p.Status.Phase {
	case corev1.PodFailed:
		return HealthDegraded
	case corev1.PodRunning:
		if podReady(p) {
			return HealthHealthy
		}
		return HealthProgressing
	case corev1.PodPending:
		return HealthProgressing
	default:
		return HealthUnknown
	}
}

// containerFailing also checks Terminated, the state between a crash and the next backoff. Without it, a
// crash loop flickers between Degraded and Progressing.
func containerFailing(cs corev1.ContainerStatus) bool {
	if w := cs.State.Waiting; w != nil && isFailureReason(w.Reason) {
		return true
	}
	if t := cs.State.Terminated; t != nil && t.ExitCode != 0 {
		return true
	}
	return false
}

func podReady(p *corev1.Pod) bool {
	for _, c := range p.Status.Conditions {
		if c.Type == corev1.PodReady {
			return c.Status == corev1.ConditionTrue
		}
	}
	return false
}

func isFailureReason(reason string) bool {
	switch reason {
	case "CrashLoopBackOff", "ImagePullBackOff", "ErrImagePull", "CreateContainerError", "CreateContainerConfigError", "RunContainerError":
		return true
	default:
		return false
	}
}

// deploymentHealth reports an expired progress deadline as Degraded even while old replicas serve, like
// `kubectl rollout status` and ArgoCD.
func deploymentHealth(d *appsv1.Deployment) Health {
	if d.Spec.Paused {
		return HealthSuspended
	}
	for _, c := range d.Status.Conditions {
		if c.Type == appsv1.DeploymentProgressing && c.Status == corev1.ConditionFalse && c.Reason == "ProgressDeadlineExceeded" {
			return HealthDegraded
		}
	}
	return replicaHealth(d.Status.Replicas, d.Status.ReadyReplicas, d.Status.UpdatedReplicas, desiredReplicas(d.Spec.Replicas))
}

// replicaSetHealth reads ReplicaFailure because a ReplicaSet that cannot create pods has no failing pod
// to show the fault.
func replicaSetHealth(rs *appsv1.ReplicaSet) Health {
	for _, c := range rs.Status.Conditions {
		if c.Type == appsv1.ReplicaSetReplicaFailure && c.Status == corev1.ConditionTrue {
			return HealthDegraded
		}
	}
	return replicaHealth(rs.Status.Replicas, rs.Status.ReadyReplicas, rs.Status.ReadyReplicas, desiredReplicas(rs.Spec.Replicas))
}

// Pods below a partition, and every pod under OnDelete, keep the old revision until an operator acts.
// ArgoCD does the same.
func statefulSetHealth(s *appsv1.StatefulSet) Health {
	desired := desiredReplicas(s.Spec.Replicas)
	updated := s.Status.UpdatedReplicas
	strategy := s.Spec.UpdateStrategy
	if strategy.Type == appsv1.OnDeleteStatefulSetStrategyType {
		updated = desired
	} else if ru := strategy.RollingUpdate; ru != nil && ru.Partition != nil {
		updated += *ru.Partition
	}
	return replicaHealth(s.Status.Replicas, s.Status.ReadyReplicas, updated, desired)
}

// replicaHealth never reports Degraded, because a fresh rollout and an outage have the same counts. See
// docs/ADR/20260611-workload-counts-never-degraded.md.
func replicaHealth(current, ready, updated, desired int32) Health {
	if desired == 0 {
		return HealthHealthy
	}
	if ready >= desired && updated >= desired && current == desired {
		return HealthHealthy
	}
	return HealthProgressing
}

// Under OnDelete, outdated pods wait for an operator, so only readiness counts.
func daemonSetHealth(d *appsv1.DaemonSet) Health {
	desired := d.Status.DesiredNumberScheduled
	if desired == 0 {
		return HealthHealthy
	}
	onDelete := d.Spec.UpdateStrategy.Type == appsv1.OnDeleteDaemonSetStrategyType
	if d.Status.NumberReady >= desired && (onDelete || d.Status.UpdatedNumberScheduled >= desired) {
		return HealthHealthy
	}
	return HealthProgressing
}

func jobHealth(j *batchv1.Job) Health {
	for _, c := range j.Status.Conditions {
		if c.Status != corev1.ConditionTrue {
			continue
		}
		switch c.Type {
		case batchv1.JobComplete:
			return HealthHealthy
		case batchv1.JobFailed:
			return HealthDegraded
		}
	}
	if j.Spec.Suspend != nil && *j.Spec.Suspend {
		return HealthSuspended
	}
	return HealthProgressing
}

func desiredReplicas(r *int32) int32 {
	if r == nil {
		return 1
	}
	return *r
}
