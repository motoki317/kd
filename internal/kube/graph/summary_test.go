package graph

import "testing"

func TestSummarizeBuiltMatchesSummarize(t *testing.T) {
	objs := decodeFixture(t, `
apiVersion: v1
kind: Pod
metadata:
  name: ok
  namespace: shop
  uid: ok-uid
status:
  phase: Running
  conditions:
    - type: Ready
      status: "True"
---
apiVersion: v1
kind: Pod
metadata:
  name: crashing
  namespace: shop
  uid: crash-uid
status:
  phase: Running
  containerStatuses:
    - state:
        waiting:
          reason: CrashLoopBackOff
`)
	want := Summarize(objs)
	if got := SummarizeBuilt(Build(objs), false); got != want {
		t.Errorf("SummarizeBuilt = %+v, want %+v (must match Summarize)", got, want)
	}
}

func TestSummarizeWorstHealth(t *testing.T) {
	// A crashing pod dominates a namespace of otherwise-healthy resources.
	degraded := decodeFixture(t, `
apiVersion: v1
kind: Pod
metadata:
  name: ok
  namespace: shop
  uid: ok-uid
status:
  phase: Running
  conditions:
    - type: Ready
      status: "True"
---
apiVersion: v1
kind: Pod
metadata:
  name: crashing
  namespace: shop
  uid: crash-uid
status:
  phase: Running
  containerStatuses:
    - state:
        waiting:
          reason: CrashLoopBackOff
`)
	if got := Summarize(degraded); got.Health != HealthDegraded {
		t.Errorf("Summarize health = %q, want Degraded", got.Health)
	}
	// Only the crashing pod is non-healthy; the ready pod must not be counted.
	if got := Summarize(degraded); got.NonReady != 1 {
		t.Errorf("Summarize NonReady = %d, want 1", got.NonReady)
	}

	// The superseded fixture's only non-historical workloads are a ready Deployment, its live
	// ReplicaSet, and a running pod — all healthy — so it summarizes Healthy (the dropped old
	// ReplicaSets must not affect the roll-up).
	if got := Summarize(decodeFixture(t, supersededRSFixture)); got.Health != HealthHealthy || got.NonReady != 0 {
		t.Errorf("Summarize(superseded) = %+v, want Healthy/0", got)
	}

	// A lone pending pod rolls up to Progressing.
	progressing := decodeFixture(t, `
apiVersion: v1
kind: Pod
metadata:
  name: starting
  namespace: shop
  uid: starting-uid
status:
  phase: Pending
`)
	if got := Summarize(progressing); got.Health != HealthProgressing || got.NonReady != 1 {
		t.Errorf("Summarize(pending) = %+v, want Progressing/1", got)
	}
}

// TestSummarizeIgnoresUnknown pins the rule that Unknown resources (unclassifiable custom
// resources) are noise an operator can't act on, so they affect neither the actionable "not
// ready" count NOR the dot color — a namespace reads by its actionable resources alone.
func TestSummarizeIgnoresUnknown(t *testing.T) {
	// A namespace mixing one real problem with Unknown noise: the count reflects only the
	// actionable Degraded resource, and the color is Degraded (Unknown doesn't change either).
	mixed := &Graph{Nodes: []Node{
		{Namespace: "shop", Health: HealthHealthy},
		{Namespace: "shop", Health: HealthDegraded},
		{Namespace: "shop", Health: HealthUnknown},
		{Namespace: "shop", Health: HealthUnknown},
	}}
	if got := SummarizeBuilt(mixed, false); got.NonReady != 1 || got.Health != HealthDegraded {
		t.Errorf("SummarizeBuilt(mixed) = %+v, want Degraded/1", got)
	}

	// Healthy + Unknown reads as Healthy/0: the Unknown resource doesn't drag an otherwise-fine
	// namespace to a misleading gray.
	withUnknown := &Graph{Nodes: []Node{
		{Namespace: "shop", Health: HealthHealthy},
		{Namespace: "shop", Health: HealthUnknown},
	}}
	if got := SummarizeBuilt(withUnknown, false); got.NonReady != 0 || got.Health != HealthHealthy {
		t.Errorf("SummarizeBuilt(withUnknown) = %+v, want Healthy/0", got)
	}
}

// Every namespace's snapshot carries the cluster-scoped Nodes (for placement edges), so a single
// unhealthy Node — cordoned (Suspended) or NotReady (Degraded) — must not roll into a per-namespace
// indicator and make every namespace look troubled over one cluster-level event. Nodes surface in
// the Nodes view, not the sidebar dot.
func TestSummarizeIgnoresClusterScopedNodes(t *testing.T) {
	objs := decodeFixture(t, `
apiVersion: v1
kind: Pod
metadata:
  name: ok
  namespace: shop
  uid: ok-uid
status:
  phase: Running
  conditions:
    - type: Ready
      status: "True"
---
apiVersion: v1
kind: Node
metadata:
  name: worker-1
  uid: node-uid
status:
  conditions:
    - type: Ready
      status: "False"
`)
	if got := Summarize(objs); got.Health != HealthHealthy || got.NonReady != 0 {
		t.Errorf("Summarize with an unhealthy cluster-scoped Node = %+v, want Healthy/0", got)
	}
}

// SummarizeCluster is the inverse of the per-namespace rollup: it counts ONLY cluster-scoped
// objects, so the __cluster__ sidebar entry reflects node/PV health and a namespaced pod's state
// must NOT leak into it. (TestSummarizeIgnoresClusterScopedNodes pins the other direction.)
func TestSummarizeCluster(t *testing.T) {
	objs := decodeFixture(t, `
apiVersion: v1
kind: Pod
metadata:
  name: ok
  namespace: shop
  uid: ok-uid
status:
  phase: Running
  conditions:
    - type: Ready
      status: "True"
---
apiVersion: v1
kind: Node
metadata:
  name: worker-1
  uid: node-uid
status:
  conditions:
    - type: Ready
      status: "False"
`)
	// The NotReady cluster-scoped Node sets the cluster health; the healthy namespaced pod is excluded.
	if got := SummarizeCluster(objs); got.Health != HealthDegraded || got.NonReady != 1 {
		t.Errorf("SummarizeCluster = %+v, want Degraded/1 (only the cluster-scoped Node counts)", got)
	}
}
