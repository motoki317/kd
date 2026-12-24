package graph

import (
	"strings"
	"testing"

	appsv1 "k8s.io/api/apps/v1"
	batchv1 "k8s.io/api/batch/v1"
	corev1 "k8s.io/api/core/v1"
	networkingv1 "k8s.io/api/networking/v1"
	policyv1 "k8s.io/api/policy/v1"
	"k8s.io/apimachinery/pkg/api/resource"
	metav1 "k8s.io/apimachinery/pkg/apis/meta/v1"
	"k8s.io/apimachinery/pkg/apis/meta/v1/unstructured"
	"k8s.io/apimachinery/pkg/runtime"
)

func TestPodStatusSummary(t *testing.T) {
	waiting := func(reason string) corev1.Pod {
		return corev1.Pod{Status: corev1.PodStatus{
			Phase:             corev1.PodRunning,
			ContainerStatuses: []corev1.ContainerStatus{{State: corev1.ContainerState{Waiting: &corev1.ContainerStateWaiting{Reason: reason}}}},
		}}
	}

	tests := map[string]struct {
		pod  corev1.Pod
		want string
	}{
		"running falls back to phase": {
			pod:  corev1.Pod{Status: corev1.PodStatus{Phase: corev1.PodRunning}},
			want: "Running",
		},
		"running with all containers ready stays Running": {
			pod: corev1.Pod{Status: corev1.PodStatus{
				Phase:             corev1.PodRunning,
				ContainerStatuses: []corev1.ContainerStatus{{Ready: true}, {Ready: true}},
			}},
			want: "Running",
		},
		"running with a not-ready container shows ready/total": {
			pod: corev1.Pod{Status: corev1.PodStatus{
				Phase:             corev1.PodRunning,
				ContainerStatuses: []corev1.ContainerStatus{{Ready: true}, {Ready: false}},
			}},
			want: "Running 1/2",
		},
		"pending falls back to phase": {
			pod:  corev1.Pod{Status: corev1.PodStatus{Phase: corev1.PodPending}},
			want: "Pending",
		},
		"unschedulable pending surfaces the PodScheduled reason, not a bare Pending": {
			pod: corev1.Pod{Status: corev1.PodStatus{
				Phase: corev1.PodPending,
				Conditions: []corev1.PodCondition{{
					Type: corev1.PodScheduled, Status: corev1.ConditionFalse, Reason: "Unschedulable",
					Message: "0/3 nodes are available: 3 Insufficient cpu.",
				}},
			}},
			want: "Unschedulable",
		},
		"a scheduled pending pod (PodScheduled true) still reads Pending": {
			pod: corev1.Pod{Status: corev1.PodStatus{
				Phase:      corev1.PodPending,
				Conditions: []corev1.PodCondition{{Type: corev1.PodScheduled, Status: corev1.ConditionTrue}},
			}},
			want: "Pending",
		},
		"crash-looping container shows its reason, not Running": {
			pod:  waiting("CrashLoopBackOff"),
			want: "CrashLoopBackOff",
		},
		"image pull failure shows its reason": {
			pod:  waiting("ImagePullBackOff"),
			want: "ImagePullBackOff",
		},
		"terminated with error shows the reason": {
			pod: corev1.Pod{Status: corev1.PodStatus{
				Phase:             corev1.PodRunning,
				ContainerStatuses: []corev1.ContainerStatus{{State: corev1.ContainerState{Terminated: &corev1.ContainerStateTerminated{Reason: "OOMKilled"}}}},
			}},
			want: "OOMKilled",
		},
		"completed terminated container is not treated as an error": {
			pod: corev1.Pod{Status: corev1.PodStatus{
				Phase:             corev1.PodSucceeded,
				ContainerStatuses: []corev1.ContainerStatus{{State: corev1.ContainerState{Terminated: &corev1.ContainerStateTerminated{Reason: "Completed"}}}},
			}},
			want: "Succeeded",
		},
		"failing init container shows Init:<reason>": {
			pod: corev1.Pod{Status: corev1.PodStatus{
				Phase:                 corev1.PodPending,
				InitContainerStatuses: []corev1.ContainerStatus{{State: corev1.ContainerState{Waiting: &corev1.ContainerStateWaiting{Reason: "CrashLoopBackOff"}}}},
			}},
			want: "Init:CrashLoopBackOff",
		},
		"deletion shows Terminating": {
			pod:  corev1.Pod{ObjectMeta: metav1.ObjectMeta{DeletionTimestamp: &metav1.Time{}}, Status: corev1.PodStatus{Phase: corev1.PodRunning}},
			want: "Terminating",
		},
	}
	for name, tc := range tests {
		t.Run(name, func(t *testing.T) {
			if got := podStatusSummary(&tc.pod); got != tc.want {
				t.Errorf("podStatusSummary = %q, want %q", got, tc.want)
			}
		})
	}
}

func TestPodHealthFailingInitContainer(t *testing.T) {
	pod := &corev1.Pod{Status: corev1.PodStatus{
		Phase:                 corev1.PodPending,
		InitContainerStatuses: []corev1.ContainerStatus{{State: corev1.ContainerState{Waiting: &corev1.ContainerStateWaiting{Reason: "CrashLoopBackOff"}}}},
	}}
	if got := health(pod); got != HealthDegraded {
		t.Errorf("health(init crash-loop) = %q, want Degraded", got)
	}
}

// A crash-looping container alternates between CrashLoopBackOff and Terminated.
func TestPodHealthTerminatedError(t *testing.T) {
	crashed := &corev1.Pod{Status: corev1.PodStatus{
		Phase:             corev1.PodRunning,
		ContainerStatuses: []corev1.ContainerStatus{{State: corev1.ContainerState{Terminated: &corev1.ContainerStateTerminated{Reason: "Error", ExitCode: 1}}}},
	}}
	if got := health(crashed); got != HealthDegraded {
		t.Errorf("health(Terminated:Error container) = %q, want Degraded", got)
	}

	initCrashed := &corev1.Pod{Status: corev1.PodStatus{
		Phase:                 corev1.PodPending,
		InitContainerStatuses: []corev1.ContainerStatus{{State: corev1.ContainerState{Terminated: &corev1.ContainerStateTerminated{Reason: "Error", ExitCode: 1}}}},
	}}
	if got := health(initCrashed); got != HealthDegraded {
		t.Errorf("health(init Terminated:Error) = %q, want Degraded", got)
	}

	// An Argo Workflow step pod is Succeeded even when its main container failed.
	argoStep := &corev1.Pod{Status: corev1.PodStatus{
		Phase:             corev1.PodSucceeded,
		ContainerStatuses: []corev1.ContainerStatus{{Name: "main", State: corev1.ContainerState{Terminated: &corev1.ContainerStateTerminated{Reason: "Error", ExitCode: 1}}}},
	}}
	if got := health(argoStep); got != HealthHealthy {
		t.Errorf("health(Succeeded pod, failed main) = %q, want Healthy", got)
	}
}

// A transient reason in the list would show every starting pod as Degraded.
func TestIsFailureReason(t *testing.T) {
	for _, r := range []string{
		"CrashLoopBackOff", "ImagePullBackOff", "ErrImagePull",
		"CreateContainerError", "CreateContainerConfigError", "RunContainerError",
	} {
		if !isFailureReason(r) {
			t.Errorf("isFailureReason(%q) = false, want true (a real failure)", r)
		}
	}
	for _, r := range []string{"ContainerCreating", "PodInitializing", "", "Completed"} {
		if isFailureReason(r) {
			t.Errorf("isFailureReason(%q) = true, want false (transient/normal, not a failure)", r)
		}
	}
}

func TestNodeHealthAndStatus(t *testing.T) {
	node := func(ready corev1.ConditionStatus, unschedulable bool, extra ...corev1.NodeCondition) *corev1.Node {
		conds := append([]corev1.NodeCondition{{Type: corev1.NodeReady, Status: ready}}, extra...)
		return &corev1.Node{Spec: corev1.NodeSpec{Unschedulable: unschedulable}, Status: corev1.NodeStatus{Conditions: conds}}
	}

	tests := []struct {
		name       string
		node       *corev1.Node
		wantHealth Health
		wantStatus string
	}{
		{"ready", node(corev1.ConditionTrue, false), HealthHealthy, "Ready"},
		{"not ready", node(corev1.ConditionFalse, false), HealthDegraded, "NotReady"},
		{"cordoned but ready", node(corev1.ConditionTrue, true), HealthSuspended, "Ready,SchedulingDisabled"},
		{"cordoned and not ready", node(corev1.ConditionFalse, true), HealthDegraded, "NotReady,SchedulingDisabled"},
		{
			"memory pressure",
			node(corev1.ConditionTrue, false, corev1.NodeCondition{Type: corev1.NodeMemoryPressure, Status: corev1.ConditionTrue}),
			HealthDegraded, "Ready · MemoryPressure",
		},
		{
			"disk and pid pressure",
			node(corev1.ConditionTrue, false,
				corev1.NodeCondition{Type: corev1.NodeDiskPressure, Status: corev1.ConditionTrue},
				corev1.NodeCondition{Type: corev1.NodePIDPressure, Status: corev1.ConditionTrue}),
			HealthDegraded, "Ready · DiskPressure, PIDPressure",
		},
		{
			"not ready with reason",
			&corev1.Node{Status: corev1.NodeStatus{Conditions: []corev1.NodeCondition{
				{Type: corev1.NodeReady, Status: corev1.ConditionFalse, Reason: "KubeletNotReady"},
			}}},
			HealthDegraded, "NotReady · KubeletNotReady",
		},
	}
	for _, tc := range tests {
		t.Run(tc.name, func(t *testing.T) {
			if got := health(tc.node); got != tc.wantHealth {
				t.Errorf("health = %q, want %q", got, tc.wantHealth)
			}
			if got := statusSummary(tc.node); got != tc.wantStatus {
				t.Errorf("status = %q, want %q", got, tc.wantStatus)
			}
		})
	}
}

func TestNamespaceHealthAndStatus(t *testing.T) {
	active := &corev1.Namespace{Status: corev1.NamespaceStatus{Phase: corev1.NamespaceActive}}
	if got := health(active); got != HealthHealthy {
		t.Errorf("Active namespace health = %q, want Healthy", got)
	}
	if got := statusSummary(active); got != "" {
		t.Errorf("Active namespace status = %q, want empty", got)
	}
	term := &corev1.Namespace{Status: corev1.NamespaceStatus{Phase: corev1.NamespaceTerminating}}
	if got := health(term); got != HealthProgressing {
		t.Errorf("Terminating namespace health = %q, want Progressing", got)
	}
	if got := statusSummary(term); got != "Terminating" {
		t.Errorf("Terminating namespace status = %q, want Terminating", got)
	}
}

func TestStatusSummaryIngress(t *testing.T) {
	rules := func(hosts ...string) *networkingv1.Ingress {
		ing := &networkingv1.Ingress{}
		for _, h := range hosts {
			ing.Spec.Rules = append(ing.Spec.Rules, networkingv1.IngressRule{Host: h})
		}
		return ing
	}
	tests := map[string]struct {
		ing  *networkingv1.Ingress
		want string
	}{
		"single host":             {rules("app.example.com"), "app.example.com"},
		"multiple distinct hosts": {rules("a.example.com", "b.example.com"), "a.example.com +1"},
		"duplicate hosts dedupe":  {rules("a.example.com", "a.example.com"), "a.example.com"},
		"host-less catch-all":     {rules(), "*"},
	}
	for name, tc := range tests {
		t.Run(name, func(t *testing.T) {
			if got := statusSummary(tc.ing); got != tc.want {
				t.Errorf("statusSummary(Ingress) = %q, want %q", got, tc.want)
			}
		})
	}
}

func TestPVHealthAndStatus(t *testing.T) {
	pv := func(phase corev1.PersistentVolumePhase, capacity string) *corev1.PersistentVolume {
		p := &corev1.PersistentVolume{Status: corev1.PersistentVolumeStatus{Phase: phase}}
		if capacity != "" {
			p.Spec.Capacity = corev1.ResourceList{corev1.ResourceStorage: resource.MustParse(capacity)}
		}
		return p
	}
	tests := []struct {
		name       string
		pv         *corev1.PersistentVolume
		wantHealth Health
		wantStatus string
	}{
		{"available", pv(corev1.VolumeAvailable, "20Gi"), HealthHealthy, "Available 20Gi"},
		{"bound", pv(corev1.VolumeBound, "20Gi"), HealthHealthy, "Bound 20Gi"},
		{"released", pv(corev1.VolumeReleased, ""), HealthProgressing, "Released"},
		{"failed", pv(corev1.VolumeFailed, ""), HealthDegraded, "Failed"},
	}
	for _, tc := range tests {
		t.Run(tc.name, func(t *testing.T) {
			if got := health(tc.pv); got != tc.wantHealth {
				t.Errorf("health(PV %s) = %q, want %q", tc.name, got, tc.wantHealth)
			}
			if got := statusSummary(tc.pv); got != tc.wantStatus {
				t.Errorf("statusSummary(PV %s) = %q, want %q", tc.name, got, tc.wantStatus)
			}
		})
	}

	retained := pv(corev1.VolumeReleased, "")
	retained.Spec.PersistentVolumeReclaimPolicy = corev1.PersistentVolumeReclaimRetain
	retained.Spec.ClaimRef = &corev1.ObjectReference{Namespace: "team-a", Name: "old-claim"}
	if got := health(retained); got != HealthSuspended {
		t.Errorf("health(Released+Retain PV) = %q, want Suspended", got)
	}
	if got := statusMessage(retained, HealthSuspended); !strings.Contains(got, "team-a/old-claim") {
		t.Errorf("statusMessage(Released+Retain PV) = %q, want the stale claim named", got)
	}
}

func TestPVCHealthAndStatus(t *testing.T) {
	pvc := func(phase corev1.PersistentVolumeClaimPhase, capacity string) *corev1.PersistentVolumeClaim {
		p := &corev1.PersistentVolumeClaim{Status: corev1.PersistentVolumeClaimStatus{Phase: phase}}
		if capacity != "" {
			p.Status.Capacity = corev1.ResourceList{corev1.ResourceStorage: resource.MustParse(capacity)}
		}
		return p
	}
	tests := []struct {
		name       string
		pvc        *corev1.PersistentVolumeClaim
		wantHealth Health
		wantStatus string
	}{
		{"bound with capacity", pvc(corev1.ClaimBound, "10Gi"), HealthHealthy, "Bound 10Gi"},
		{"pending", pvc(corev1.ClaimPending, ""), HealthProgressing, "Pending"},
		{"lost", pvc(corev1.ClaimLost, ""), HealthDegraded, "Lost"},
	}
	for _, tc := range tests {
		t.Run(tc.name, func(t *testing.T) {
			if got := health(tc.pvc); got != tc.wantHealth {
				t.Errorf("health(PVC %s) = %q, want %q", tc.name, got, tc.wantHealth)
			}
			if got := statusSummary(tc.pvc); got != tc.wantStatus {
				t.Errorf("statusSummary(PVC %s) = %q, want %q", tc.name, got, tc.wantStatus)
			}
		})
	}
}

func TestPDBHealthAndStatus(t *testing.T) {
	pdb := func(current, desired int32) *policyv1.PodDisruptionBudget {
		return &policyv1.PodDisruptionBudget{Status: policyv1.PodDisruptionBudgetStatus{
			CurrentHealthy: current, DesiredHealthy: desired,
		}}
	}
	tests := []struct {
		name       string
		pdb        *policyv1.PodDisruptionBudget
		wantHealth Health
		wantStatus string
	}{
		{"meets floor exactly", pdb(8, 8), HealthHealthy, "8 healthy"},
		{"above floor", pdb(10, 8), HealthHealthy, "10 healthy"},
		{"below floor", pdb(6, 8), HealthDegraded, "6/8 healthy"},
		{"zero floor with a healthy pod", pdb(1, 0), HealthHealthy, "1 healthy"},
		{"no pods", pdb(0, 0), HealthHealthy, "0 healthy"},
	}
	for _, tc := range tests {
		t.Run(tc.name, func(t *testing.T) {
			if got := health(tc.pdb); got != tc.wantHealth {
				t.Errorf("health(PDB %s) = %q, want %q", tc.name, got, tc.wantHealth)
			}
			if got := statusSummary(tc.pdb); got != tc.wantStatus {
				t.Errorf("statusSummary(PDB %s) = %q, want %q", tc.name, got, tc.wantStatus)
			}
		})
	}
}

// SyncFailed here means that the pods' controller has no scale subresource, as with Argo Workflow pods.
func TestPDBHealthIgnoresBenignDisruptionBlocked(t *testing.T) {
	p := &policyv1.PodDisruptionBudget{Status: policyv1.PodDisruptionBudgetStatus{
		CurrentHealthy: 10, DesiredHealthy: 8, DisruptionsAllowed: 0,
		Conditions: []metav1.Condition{{Type: "DisruptionAllowed", Status: metav1.ConditionFalse, Reason: "SyncFailed"}},
	}}
	if got := health(p); got != HealthHealthy {
		t.Errorf("health(budget-met PDB with SyncFailed) = %q, want Healthy", got)
	}
}

func TestStatusMessage(t *testing.T) {
	healthyPod := &corev1.Pod{Status: corev1.PodStatus{Phase: corev1.PodRunning}}
	if got := statusMessage(healthyPod, HealthHealthy); got != "" {
		t.Errorf("statusMessage(healthy) = %q, want \"\"", got)
	}

	unsched := &corev1.Pod{Status: corev1.PodStatus{
		Phase: corev1.PodPending,
		Conditions: []corev1.PodCondition{{
			Type: corev1.PodScheduled, Status: corev1.ConditionFalse, Reason: "Unschedulable",
			Message: "0/3 nodes are available: 3 Insufficient cpu.",
		}},
	}}
	if got := statusMessage(unsched, HealthProgressing); got != "0/3 nodes are available: 3 Insufficient cpu." {
		t.Errorf("statusMessage(unschedulable pod) = %q", got)
	}

	crashing := &corev1.Pod{Status: corev1.PodStatus{
		Phase: corev1.PodRunning,
		Conditions: []corev1.PodCondition{{
			Type: corev1.PodReady, Status: corev1.ConditionFalse, Reason: "ContainersNotReady",
			Message: "containers with unready status: [main]",
		}},
	}}
	if got := statusMessage(crashing, HealthDegraded); got != "" {
		t.Errorf("statusMessage(crash-looping pod) = %q, want \"\" (tautology suppressed)", got)
	}

	wf := &unstructured.Unstructured{Object: map[string]any{
		"apiVersion": "argoproj.io/v1alpha1", "kind": "Workflow",
		"status": map[string]any{"phase": "Failed", "message": "child 'step-2' failed"},
	}}
	if got := statusMessage(wf, HealthDegraded); got != "child 'step-2' failed" {
		t.Errorf("statusMessage(failed Workflow) = %q, want the status.message", got)
	}

	deploy := &appsv1.Deployment{Status: appsv1.DeploymentStatus{Conditions: []appsv1.DeploymentCondition{{
		Type: appsv1.DeploymentProgressing, Status: corev1.ConditionFalse, Reason: "ProgressDeadlineExceeded",
		Message: "ReplicaSet \"web-abc\" has timed out progressing.",
	}}}}
	if got := statusMessage(deploy, HealthDegraded); got != "ReplicaSet \"web-abc\" has timed out progressing." {
		t.Errorf("statusMessage(stuck Deployment) = %q", got)
	}

	// The array order must not decide.
	quotaBlocked := &appsv1.Deployment{Status: appsv1.DeploymentStatus{Conditions: []appsv1.DeploymentCondition{
		{Type: appsv1.DeploymentAvailable, Status: corev1.ConditionFalse,
			Message: "Deployment does not have minimum availability."},
		{Type: appsv1.DeploymentReplicaFailure, Status: corev1.ConditionTrue, Reason: "FailedCreate",
			Message: "pods \"api-b-abc\" is forbidden: exceeded quota: tiny, requested: requests.cpu=500m, limited: requests.cpu=100m"},
	}}}
	if got := statusMessage(quotaBlocked, HealthDegraded); !strings.Contains(got, "exceeded quota") {
		t.Errorf("statusMessage(quota-blocked Deployment) = %q, want the ReplicaFailure cause", got)
	}

	stuckRollout := &appsv1.Deployment{Status: appsv1.DeploymentStatus{Conditions: []appsv1.DeploymentCondition{
		{Type: appsv1.DeploymentAvailable, Status: corev1.ConditionFalse, Reason: "MinimumReplicasUnavailable",
			Message: "Deployment does not have minimum availability."},
		{Type: appsv1.DeploymentProgressing, Status: corev1.ConditionFalse, Reason: "ProgressDeadlineExceeded",
			Message: "ReplicaSet \"shop-api-abc\" has timed out progressing."},
	}}}
	if got := statusMessage(stuckRollout, HealthDegraded); !strings.Contains(got, "timed out progressing") {
		t.Errorf("statusMessage(stuck rollout) = %q, want the Progressing message over the Available tautology", got)
	}
	onlyAvailable := &appsv1.Deployment{Status: appsv1.DeploymentStatus{Conditions: []appsv1.DeploymentCondition{
		{Type: appsv1.DeploymentAvailable, Status: corev1.ConditionFalse, Reason: "MinimumReplicasUnavailable",
			Message: "Deployment does not have minimum availability."},
	}}}
	if got := statusMessage(onlyAvailable, HealthDegraded); !strings.Contains(got, "minimum availability") {
		t.Errorf("statusMessage(only Available=False) = %q, want the Available message as the fallback", got)
	}

	rsBlocked := &appsv1.ReplicaSet{Status: appsv1.ReplicaSetStatus{Conditions: []appsv1.ReplicaSetCondition{
		{Type: appsv1.ReplicaSetReplicaFailure, Status: corev1.ConditionTrue, Reason: "FailedCreate",
			Message: "pods \"api-b-abc\" is forbidden: exceeded quota: tiny"},
	}}}
	if got := statusMessage(rsBlocked, HealthDegraded); !strings.Contains(got, "exceeded quota") {
		t.Errorf("statusMessage(quota-blocked ReplicaSet) = %q, want the ReplicaFailure cause", got)
	}

	evicted := &corev1.Pod{Status: corev1.PodStatus{
		Phase:   corev1.PodFailed,
		Reason:  "Evicted",
		Message: "The node was low on resource: memory. Container api was using 312Mi, which exceeds its request of 128Mi.",
	}}
	if got := statusMessage(evicted, HealthDegraded); !strings.Contains(got, "low on resource: memory") {
		t.Errorf("statusMessage(evicted pod) = %q, want the eviction cause from status.message", got)
	}

	now := metav1.Now()
	zombie := &corev1.Pod{
		ObjectMeta: metav1.ObjectMeta{DeletionTimestamp: &now, Finalizers: []string{"example.com/cleanup"}},
		Status: corev1.PodStatus{Conditions: []corev1.PodCondition{{
			Type: corev1.PodReady, Status: corev1.ConditionFalse, Message: "containers with unready status: [main]",
		}}},
	}
	if got := statusMessage(zombie, HealthDegraded); !strings.Contains(got, "example.com/cleanup") {
		t.Errorf("statusMessage(finalizer-stuck pod) = %q, want the finalizer name", got)
	}

	hpa := &unstructured.Unstructured{Object: map[string]any{
		"apiVersion": "autoscaling/v2", "kind": "HorizontalPodAutoscaler",
		"status": map[string]any{"conditions": []any{
			map[string]any{"type": "AbleToScale", "status": "True", "message": "the HPA controller was able to get the target's current scale"},
			map[string]any{"type": "ScalingActive", "status": "False", "reason": "FailedGetResourceMetric",
				"message": "failed to get cpu utilization: missing request for cpu in container main of Pod api-b-abc"},
		}},
	}}
	if got := statusMessage(hpa, HealthDegraded); !strings.Contains(got, "missing request for cpu") {
		t.Errorf("statusMessage(broken HPA) = %q, want the ScalingActive message", got)
	}

	deadJob := &batchv1.Job{Status: batchv1.JobStatus{Conditions: []batchv1.JobCondition{
		{Type: batchv1.JobFailed, Status: corev1.ConditionTrue, Reason: "BackoffLimitExceeded",
			Message: "Job has reached the specified backoff limit"},
	}}}
	if got := statusMessage(deadJob, HealthDegraded); got != "Job has reached the specified backoff limit" {
		t.Errorf("statusMessage(failed Job) = %q, want the Failed condition message", got)
	}

	pdbSync := &policyv1.PodDisruptionBudget{Status: policyv1.PodDisruptionBudgetStatus{
		CurrentHealthy: 0, DesiredHealthy: 3,
		Conditions: []metav1.Condition{{
			Type: "DisruptionAllowed", Status: metav1.ConditionFalse, Reason: "SyncFailed",
			Message: "workflows.argoproj.io does not implement the scale subresource",
		}},
	}}
	if got := statusMessage(pdbSync, HealthDegraded); got != "workflows.argoproj.io does not implement the scale subresource" {
		t.Errorf("statusMessage(SyncFailed PDB) = %q, want the condition message", got)
	}
	pdbFloor := &policyv1.PodDisruptionBudget{Status: policyv1.PodDisruptionBudgetStatus{
		CurrentHealthy: 1, DesiredHealthy: 3,
		Conditions: []metav1.Condition{{Type: "DisruptionAllowed", Status: metav1.ConditionFalse, Reason: "InsufficientPods"}},
	}}
	if got := statusMessage(pdbFloor, HealthDegraded); got != "InsufficientPods" {
		t.Errorf("statusMessage(InsufficientPods PDB) = %q, want the reason fallback", got)
	}

	long := &unstructured.Unstructured{Object: map[string]any{
		"status": map[string]any{"message": strings.Repeat("x", 500)},
	}}
	got := statusMessage(long, HealthDegraded)
	if len([]rune(got)) != maxStatusMessage || !strings.HasSuffix(got, "…") {
		t.Errorf("statusMessage(long) len = %d (want %d, ellipsis-terminated)", len([]rune(got)), maxStatusMessage)
	}
}

func TestStatusSummaryService(t *testing.T) {
	svc := &corev1.Service{Spec: corev1.ServiceSpec{Type: corev1.ServiceTypeLoadBalancer}}
	if got := statusSummary(svc); got != "LoadBalancer" {
		t.Errorf("statusSummary(Service) = %q, want LoadBalancer", got)
	}
}

func TestDeploymentHealth(t *testing.T) {
	three := int32(3)
	tru := true

	stuck := &appsv1.Deployment{
		Spec: appsv1.DeploymentSpec{Replicas: &three},
		Status: appsv1.DeploymentStatus{
			Replicas: 3, ReadyReplicas: 3, UpdatedReplicas: 1,
			Conditions: []appsv1.DeploymentCondition{{
				Type: appsv1.DeploymentProgressing, Status: corev1.ConditionFalse, Reason: "ProgressDeadlineExceeded",
			}},
		},
	}
	if got := health(stuck); got != HealthDegraded {
		t.Errorf("health(deadline-exceeded Deployment) = %q, want Degraded", got)
	}
	if got := statusSummary(stuck); got != "rollout failed" {
		t.Errorf("statusSummary(deadline-exceeded Deployment) = %q, want \"rollout failed\"", got)
	}

	rolling := &appsv1.Deployment{
		Spec:   appsv1.DeploymentSpec{Replicas: &three},
		Status: appsv1.DeploymentStatus{Replicas: 3, ReadyReplicas: 3, UpdatedReplicas: 1},
	}
	if got := health(rolling); got != HealthProgressing {
		t.Errorf("health(rolling Deployment) = %q, want Progressing", got)
	}

	ready := &appsv1.Deployment{
		Spec:   appsv1.DeploymentSpec{Replicas: &three},
		Status: appsv1.DeploymentStatus{Replicas: 3, ReadyReplicas: 3, UpdatedReplicas: 3},
	}
	if got := health(ready); got != HealthHealthy {
		t.Errorf("health(ready Deployment) = %q, want Healthy", got)
	}

	paused := &appsv1.Deployment{Spec: appsv1.DeploymentSpec{Replicas: &three, Paused: tru}}
	if got := health(paused); got != HealthSuspended {
		t.Errorf("health(paused Deployment) = %q, want Suspended", got)
	}
	if got := statusSummary(paused); got != "Paused" {
		t.Errorf("statusSummary(paused Deployment) = %q, want Paused", got)
	}

	if got := statusSummary(ready); got != "3/3" {
		t.Errorf("statusSummary(ready Deployment) = %q, want 3/3", got)
	}

	allDown := &appsv1.Deployment{
		Spec:   appsv1.DeploymentSpec{Replicas: &three},
		Status: appsv1.DeploymentStatus{Replicas: 3, ReadyReplicas: 0, UpdatedReplicas: 3},
	}
	if got := health(allDown); got != HealthProgressing {
		t.Errorf("health(zero-ready Deployment) = %q, want Progressing", got)
	}
}

// OrderedReady creates pods one at a time, so a normal first rollout stays at zero ready for a while.
func TestStatefulSetStartupIsProgressing(t *testing.T) {
	three := int32(3)
	starting := &appsv1.StatefulSet{
		Spec:   appsv1.StatefulSetSpec{Replicas: &three},
		Status: appsv1.StatefulSetStatus{Replicas: 1, ReadyReplicas: 0, UpdatedReplicas: 1},
	}
	if got := health(starting); got != HealthProgressing {
		t.Errorf("health(starting StatefulSet) = %q, want Progressing", got)
	}
	scaling := &appsv1.StatefulSet{
		Spec:   appsv1.StatefulSetSpec{Replicas: &three},
		Status: appsv1.StatefulSetStatus{Replicas: 0, ReadyReplicas: 0, UpdatedReplicas: 0},
	}
	if got := health(scaling); got != HealthProgressing {
		t.Errorf("health(scaling-from-zero StatefulSet) = %q, want Progressing", got)
	}
}

func TestHeldRolloutHealth(t *testing.T) {
	three, partition := int32(3), int32(2)
	sts := func(us appsv1.StatefulSetUpdateStrategy, ready, updated int32) *appsv1.StatefulSet {
		return &appsv1.StatefulSet{
			Spec:   appsv1.StatefulSetSpec{Replicas: &three, UpdateStrategy: us},
			Status: appsv1.StatefulSetStatus{Replicas: 3, ReadyReplicas: ready, UpdatedReplicas: updated},
		}
	}
	ds := func(typ appsv1.DaemonSetUpdateStrategyType, ready int32) *appsv1.DaemonSet {
		return &appsv1.DaemonSet{
			Spec:   appsv1.DaemonSetSpec{UpdateStrategy: appsv1.DaemonSetUpdateStrategy{Type: typ}},
			Status: appsv1.DaemonSetStatus{DesiredNumberScheduled: 3, NumberReady: ready},
		}
	}
	partitioned := appsv1.StatefulSetUpdateStrategy{Type: appsv1.RollingUpdateStatefulSetStrategyType,
		RollingUpdate: &appsv1.RollingUpdateStatefulSetStrategy{Partition: &partition}}
	onDelete := appsv1.StatefulSetUpdateStrategy{Type: appsv1.OnDeleteStatefulSetStrategyType}
	for name, tc := range map[string]struct {
		obj  runtime.Object
		want Health
	}{
		"partition reached":                 {sts(partitioned, 3, 1), HealthHealthy},
		"partition not reached":             {sts(partitioned, 3, 0), HealthProgressing},
		"partition reached, pod down":       {sts(partitioned, 2, 1), HealthProgressing},
		"OnDelete StatefulSet":              {sts(onDelete, 3, 0), HealthHealthy},
		"OnDelete StatefulSet, pod down":    {sts(onDelete, 2, 0), HealthProgressing},
		"OnDelete DaemonSet":                {ds(appsv1.OnDeleteDaemonSetStrategyType, 3), HealthHealthy},
		"OnDelete DaemonSet, pod down":      {ds(appsv1.OnDeleteDaemonSetStrategyType, 2), HealthProgressing},
		"RollingUpdate DaemonSet, outdated": {ds(appsv1.RollingUpdateDaemonSetStrategyType, 3), HealthProgressing},
	} {
		if got := health(tc.obj); got != tc.want {
			t.Errorf("%s = %q, want %q", name, got, tc.want)
		}
	}
}

func TestReplicaSetFailureIsDegraded(t *testing.T) {
	three := int32(3)
	blocked := &appsv1.ReplicaSet{
		Spec: appsv1.ReplicaSetSpec{Replicas: &three},
		Status: appsv1.ReplicaSetStatus{
			Conditions: []appsv1.ReplicaSetCondition{{
				Type: appsv1.ReplicaSetReplicaFailure, Status: corev1.ConditionTrue, Reason: "FailedCreate",
			}},
		},
	}
	if got := health(blocked); got != HealthDegraded {
		t.Errorf("health(ReplicaFailure RS) = %q, want Degraded", got)
	}
	waiting := &appsv1.ReplicaSet{
		Spec:   appsv1.ReplicaSetSpec{Replicas: &three},
		Status: appsv1.ReplicaSetStatus{Replicas: 3, ReadyReplicas: 0},
	}
	if got := health(waiting); got != HealthProgressing {
		t.Errorf("health(zero-ready RS) = %q, want Progressing", got)
	}
}

func TestDaemonSetHealth(t *testing.T) {
	// The nodeSelector matches no node.
	noTargets := &appsv1.DaemonSet{Status: appsv1.DaemonSetStatus{DesiredNumberScheduled: 0}}
	if got := health(noTargets); got != HealthHealthy {
		t.Errorf("health(no-target DaemonSet) = %q, want Healthy", got)
	}

	ready := &appsv1.DaemonSet{Status: appsv1.DaemonSetStatus{
		DesiredNumberScheduled: 3, NumberReady: 3, UpdatedNumberScheduled: 3,
	}}
	if got := health(ready); got != HealthHealthy {
		t.Errorf("health(ready DaemonSet) = %q, want Healthy", got)
	}

	down := &appsv1.DaemonSet{Status: appsv1.DaemonSetStatus{
		DesiredNumberScheduled: 3, NumberReady: 0, UpdatedNumberScheduled: 0,
	}}
	if got := health(down); got != HealthProgressing {
		t.Errorf("health(none-ready DaemonSet) = %q, want Progressing", got)
	}

	rolling := &appsv1.DaemonSet{Status: appsv1.DaemonSetStatus{
		DesiredNumberScheduled: 3, NumberReady: 3, UpdatedNumberScheduled: 1,
	}}
	if got := health(rolling); got != HealthProgressing {
		t.Errorf("health(rolling DaemonSet) = %q, want Progressing", got)
	}

	partial := &appsv1.DaemonSet{Status: appsv1.DaemonSetStatus{
		DesiredNumberScheduled: 3, NumberReady: 2, UpdatedNumberScheduled: 2,
	}}
	if got := health(partial); got != HealthProgressing {
		t.Errorf("health(partial DaemonSet) = %q, want Progressing", got)
	}
}

func TestStatusSummaryJobAndCronJob(t *testing.T) {
	three := int32(3)
	suspended := true
	job := &batchv1.Job{Spec: batchv1.JobSpec{Completions: &three}, Status: batchv1.JobStatus{Succeeded: 1}}
	if got := statusSummary(job); got != "1/3" {
		t.Errorf("statusSummary(Job) = %q, want 1/3", got)
	}
	suspendedJob := &batchv1.Job{Spec: batchv1.JobSpec{Suspend: &suspended, Completions: &three}}
	if got := statusSummary(suspendedJob); got != "Suspended" {
		t.Errorf("statusSummary(suspended Job) = %q, want Suspended", got)
	}
	if got := health(suspendedJob); got != HealthSuspended {
		t.Errorf("health(suspended Job) = %q, want Suspended", got)
	}
	cj := &batchv1.CronJob{Spec: batchv1.CronJobSpec{Schedule: "*/5 * * * *", Suspend: &suspended}}
	if got := statusSummary(cj); got != "Suspended" {
		t.Errorf("statusSummary(suspended CronJob) = %q, want Suspended", got)
	}
	if got := health(cj); got != HealthSuspended {
		t.Errorf("health(suspended CronJob) = %q, want Suspended", got)
	}
	active := &batchv1.CronJob{Spec: batchv1.CronJobSpec{Schedule: "*/5 * * * *"}}
	if got := statusSummary(active); got != "*/5 * * * *" {
		t.Errorf("statusSummary(active CronJob) = %q, want the schedule", got)
	}
	if got := health(active); got != HealthHealthy {
		t.Errorf("health(active CronJob) = %q, want Healthy", got)
	}

	complete := &batchv1.Job{Status: batchv1.JobStatus{Conditions: []batchv1.JobCondition{
		{Type: batchv1.JobComplete, Status: corev1.ConditionTrue},
	}}}
	if got := health(complete); got != HealthHealthy {
		t.Errorf("health(complete Job) = %q, want Healthy", got)
	}
	failed := &batchv1.Job{Status: batchv1.JobStatus{Conditions: []batchv1.JobCondition{
		{Type: batchv1.JobFailed, Status: corev1.ConditionTrue},
	}}}
	if got := health(failed); got != HealthDegraded {
		t.Errorf("health(failed Job) = %q, want Degraded", got)
	}

	running := &batchv1.Job{Status: batchv1.JobStatus{Active: 1, Conditions: []batchv1.JobCondition{
		{Type: batchv1.JobFailed, Status: corev1.ConditionFalse},
	}}}
	if got := health(running); got != HealthProgressing {
		t.Errorf("health(running Job) = %q, want Progressing", got)
	}
}

func TestContainerStatuses(t *testing.T) {
	pod := &corev1.Pod{Status: corev1.PodStatus{
		InitContainerStatuses: []corev1.ContainerStatus{
			{Name: "setup", Ready: true, State: corev1.ContainerState{Terminated: &corev1.ContainerStateTerminated{Reason: "Completed"}}},
		},
		ContainerStatuses: []corev1.ContainerStatus{
			{Name: "app", Ready: true, RestartCount: 2, State: corev1.ContainerState{Running: &corev1.ContainerStateRunning{}}},
			{Name: "sidecar", Ready: false, State: corev1.ContainerState{Waiting: &corev1.ContainerStateWaiting{Reason: "CrashLoopBackOff"}}},
		},
	}}
	got := containerStatuses(pod)
	want := []ContainerStatus{
		{Name: "setup", Ready: true, State: "Terminated: Completed", Init: true},
		{Name: "app", Ready: true, Restarts: 2, State: "Running"},
		{Name: "sidecar", Ready: false, State: "Waiting: CrashLoopBackOff"},
	}
	if len(got) != len(want) {
		t.Fatalf("containerStatuses len = %d, want %d (%+v)", len(got), len(want), got)
	}
	for i := range want {
		if got[i] != want[i] {
			t.Errorf("containerStatuses[%d] = %+v, want %+v", i, got[i], want[i])
		}
	}

	if got := containerStatuses(&corev1.Service{}); got != nil {
		t.Errorf("containerStatuses(non-pod) = %v, want nil", got)
	}
}

func TestContainerImages(t *testing.T) {
	pod := &corev1.Pod{Spec: corev1.PodSpec{Containers: []corev1.Container{
		{Name: "app", Image: "nginx:1.25"}, {Name: "sidecar", Image: "envoy:1.29"}, {Name: "dup", Image: "nginx:1.25"},
	}}}
	if got := containerImages(pod); len(got) != 2 || got[0] != "nginx:1.25" || got[1] != "envoy:1.29" {
		t.Errorf("containerImages(pod) = %v, want [nginx:1.25 envoy:1.29] (deduped, ordered)", got)
	}

	deploy := &appsv1.Deployment{Spec: appsv1.DeploymentSpec{Template: corev1.PodTemplateSpec{
		Spec: corev1.PodSpec{Containers: []corev1.Container{{Name: "web", Image: "app:v2"}}},
	}}}
	if got := containerImages(deploy); len(got) != 1 || got[0] != "app:v2" {
		t.Errorf("containerImages(deployment) = %v, want [app:v2]", got)
	}

	if got := containerImages(&corev1.Service{}); got != nil {
		t.Errorf("containerImages(non-workload) = %v, want nil", got)
	}

	// CronJob nests its template one level deeper than the other kinds.
	tmpl := corev1.PodTemplateSpec{Spec: corev1.PodSpec{Containers: []corev1.Container{{Name: "c", Image: "tmpl:v1"}}}}
	workloads := map[string]runtime.Object{
		"ReplicaSet":  &appsv1.ReplicaSet{Spec: appsv1.ReplicaSetSpec{Template: tmpl}},
		"StatefulSet": &appsv1.StatefulSet{Spec: appsv1.StatefulSetSpec{Template: tmpl}},
		"DaemonSet":   &appsv1.DaemonSet{Spec: appsv1.DaemonSetSpec{Template: tmpl}},
		"Job":         &batchv1.Job{Spec: batchv1.JobSpec{Template: tmpl}},
		"CronJob":     &batchv1.CronJob{Spec: batchv1.CronJobSpec{JobTemplate: batchv1.JobTemplateSpec{Spec: batchv1.JobSpec{Template: tmpl}}}},
	}
	for kind, obj := range workloads {
		if got := containerImages(obj); len(got) != 1 || got[0] != "tmpl:v1" {
			t.Errorf("containerImages(%s) = %v, want [tmpl:v1]", kind, got)
		}
	}
}

func TestContainerNames(t *testing.T) {
	pod := &corev1.Pod{Spec: corev1.PodSpec{
		InitContainers: []corev1.Container{{Name: "init-fs"}, {Name: "init-migrate"}},
		Containers:     []corev1.Container{{Name: "app"}, {Name: "sidecar"}},
	}}
	if got := containerNames(pod); len(got) != 2 || got[0] != "app" || got[1] != "sidecar" {
		t.Errorf("containerNames(pod) = %v, want [app sidecar]", got)
	}
	if got := initContainerNames(pod); len(got) != 2 || got[0] != "init-fs" || got[1] != "init-migrate" {
		t.Errorf("initContainerNames(pod) = %v, want [init-fs init-migrate]", got)
	}

	plain := &corev1.Pod{Spec: corev1.PodSpec{Containers: []corev1.Container{{Name: "only"}}}}
	if got := initContainerNames(plain); got != nil {
		t.Errorf("initContainerNames(no-init pod) = %v, want nil", got)
	}
	if got := initContainerNames(&corev1.Service{}); got != nil {
		t.Errorf("initContainerNames(non-pod) = %v, want nil", got)
	}
	if got := containerNames(&corev1.Service{}); got != nil {
		t.Errorf("containerNames(non-pod) = %v, want nil", got)
	}
}

func TestContainerStateString(t *testing.T) {
	cases := []struct {
		desc  string
		state corev1.ContainerState
		want  string
	}{
		{"running", corev1.ContainerState{Running: &corev1.ContainerStateRunning{}}, "Running"},
		{"waiting with reason", corev1.ContainerState{Waiting: &corev1.ContainerStateWaiting{Reason: "CrashLoopBackOff"}}, "Waiting: CrashLoopBackOff"},
		{"waiting no reason", corev1.ContainerState{Waiting: &corev1.ContainerStateWaiting{}}, "Waiting"},
		{"waiting with reason and message", corev1.ContainerState{Waiting: &corev1.ContainerStateWaiting{Reason: "ErrImagePull", Message: "nginx:9.9.9: not found"}}, "Waiting: ErrImagePull — nginx:9.9.9: not found"},
		{"crashloop message suppressed", corev1.ContainerState{Waiting: &corev1.ContainerStateWaiting{Reason: "CrashLoopBackOff", Message: "back-off 5m0s restarting failed container=main pod=api-1_shop(uid)"}}, "Waiting: CrashLoopBackOff"},
		{"terminated with reason (clean exit, no code)", corev1.ContainerState{Terminated: &corev1.ContainerStateTerminated{Reason: "Error"}}, "Terminated: Error"},
		{"terminated with reason and exit code", corev1.ContainerState{Terminated: &corev1.ContainerStateTerminated{Reason: "Error", ExitCode: 1}}, "Terminated: Error (exit 1)"},
		{"terminated OOMKilled with exit code", corev1.ContainerState{Terminated: &corev1.ContainerStateTerminated{Reason: "OOMKilled", ExitCode: 137}}, "Terminated: OOMKilled (exit 137)"},
		{"terminated exit code only, no reason", corev1.ContainerState{Terminated: &corev1.ContainerStateTerminated{ExitCode: 2}}, "Terminated: exit 2"},
		{"terminated no reason", corev1.ContainerState{Terminated: &corev1.ContainerStateTerminated{}}, "Terminated"},
		// The kubelet has not reported yet.
		{"empty", corev1.ContainerState{}, "Unknown"},
	}
	for _, c := range cases {
		if got := containerStateString(c.state); got != c.want {
			t.Errorf("%s: containerStateString = %q, want %q", c.desc, got, c.want)
		}
	}
}

func TestPodRestarts(t *testing.T) {
	pod := &corev1.Pod{Status: corev1.PodStatus{ContainerStatuses: []corev1.ContainerStatus{
		{RestartCount: 3}, {RestartCount: 5},
	}}}
	if got := podRestarts(pod); got != 8 {
		t.Errorf("podRestarts = %d, want 8", got)
	}
	initLoop := &corev1.Pod{Status: corev1.PodStatus{
		InitContainerStatuses: []corev1.ContainerStatus{{RestartCount: 4}},
		ContainerStatuses:     nil,
	}}
	if got := podRestarts(initLoop); got != 4 {
		t.Errorf("podRestarts(init-crashloop) = %d, want 4", got)
	}
	if got := podRestarts(&corev1.Service{}); got != 0 {
		t.Errorf("podRestarts(non-pod) = %d, want 0", got)
	}
}
