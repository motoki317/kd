package graph

import "testing"

func TestSummarizeWorstHealth(t *testing.T) {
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
	if got := Summarize(degraded); got.NonReady != 1 {
		t.Errorf("Summarize NonReady = %d, want 1", got.NonReady)
	}

	if got := Summarize(decodeFixture(t, supersededRSFixture)); got.Health != HealthHealthy || got.NonReady != 0 {
		t.Errorf("Summarize(superseded) = %+v, want Healthy/0", got)
	}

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

func TestSummarizeIgnoresUnknown(t *testing.T) {
	mixed := &Graph{Nodes: []Node{
		{Namespace: "shop", Health: HealthHealthy},
		{Namespace: "shop", Health: HealthDegraded},
		{Namespace: "shop", Health: HealthUnknown},
		{Namespace: "shop", Health: HealthUnknown},
	}}
	if got := SummarizeBuilt(mixed, false); got.NonReady != 1 || got.Health != HealthDegraded {
		t.Errorf("SummarizeBuilt(mixed) = %+v, want Degraded/1", got)
	}

	withUnknown := &Graph{Nodes: []Node{
		{Namespace: "shop", Health: HealthHealthy},
		{Namespace: "shop", Health: HealthUnknown},
	}}
	if got := SummarizeBuilt(withUnknown, false); got.NonReady != 0 || got.Health != HealthHealthy {
		t.Errorf("SummarizeBuilt(withUnknown) = %+v, want Healthy/0", got)
	}
}

// A namespace snapshot can carry cluster-scoped objects for its edges.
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
	if got := SummarizeCluster(objs); got.Health != HealthDegraded || got.NonReady != 1 {
		t.Errorf("SummarizeCluster = %+v, want Degraded/1 (only the cluster-scoped Node counts)", got)
	}
}
