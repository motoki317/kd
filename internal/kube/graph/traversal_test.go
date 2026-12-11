package graph

import (
	"slices"
	"testing"
)

func TestDescendantPods(t *testing.T) {
	g := Build(decodeFixture(t, ownershipFixture)) // Deployment(dep-uid) -> RS(rs-uid) -> 2 pods
	bothPods := []PodIdentity{{Namespace: "shop", Name: "web-abc-1"}, {Namespace: "shop", Name: "web-abc-2"}}

	tests := map[string][]PodIdentity{
		"dep-uid":    bothPods,                                 // Deployment aggregates every pod under its ReplicaSets
		"rs-uid":     bothPods,                                 // ReplicaSet aggregates its own pods
		"pod1-uid":   {{Namespace: "shop", Name: "web-abc-1"}}, // a Pod resolves to just itself
		"absent-uid": nil,                                      // unknown node owns nothing
	}
	for id, want := range tests {
		if got := g.DescendantPods(id); !slices.Equal(got, want) {
			t.Errorf("DescendantPods(%q) = %v, want %v", id, got, want)
		}
	}
}

// BuildForLogs keeps a completed controller-pod so a finished Job/CronJob/Workflow's logs stay
// reachable, while the displayed Build still drops it as clutter. Without this, a finished run's
// Logs tab (which has nothing but completed pods) was silently empty.
func TestBuildForLogsKeepsCompletedPods(t *testing.T) {
	const fixture = `
apiVersion: batch/v1
kind: Job
metadata: { name: migrate, namespace: shop, uid: job-uid }
---
apiVersion: v1
kind: Pod
metadata:
  name: migrate-xyz
  namespace: shop
  uid: pod-uid
  ownerReferences:
    - { apiVersion: batch/v1, kind: Job, name: migrate, uid: job-uid, controller: true }
status: { phase: Succeeded }
`
	objs := decodeFixture(t, fixture)
	if got := Build(objs).DescendantPods("job-uid"); len(got) != 0 {
		t.Errorf("Build should drop the completed pod; DescendantPods = %v", got)
	}
	want := []PodIdentity{{Namespace: "shop", Name: "migrate-xyz"}}
	if got := BuildForLogs(objs).DescendantPods("job-uid"); !slices.Equal(got, want) {
		t.Errorf("BuildForLogs should keep the completed pod; DescendantPods = %v, want %v", got, want)
	}
}

// BuildForLogs still drops a superseded (zero-replica) ReplicaSet, so a Deployment's aggregated logs
// don't pull in the completed pods of an old rollout revision — that path stays broken on purpose.
func TestBuildForLogsStillDropsSupersededReplicaSets(t *testing.T) {
	const fixture = `
apiVersion: apps/v1
kind: Deployment
metadata: { name: web, namespace: shop, uid: dep-uid }
---
apiVersion: apps/v1
kind: ReplicaSet
metadata:
  name: web-old
  namespace: shop
  uid: oldrs-uid
  ownerReferences:
    - { apiVersion: apps/v1, kind: Deployment, name: web, uid: dep-uid, controller: true }
spec: { replicas: 0 }
status: { replicas: 0 }
---
apiVersion: v1
kind: Pod
metadata:
  name: web-old-pod
  namespace: shop
  uid: oldpod-uid
  ownerReferences:
    - { apiVersion: apps/v1, kind: ReplicaSet, name: web-old, uid: oldrs-uid, controller: true }
status: { phase: Succeeded }
`
	objs := decodeFixture(t, fixture)
	if got := BuildForLogs(objs).DescendantPods("dep-uid"); len(got) != 0 {
		t.Errorf("BuildForLogs must not reach a pod under a superseded ReplicaSet; got %v", got)
	}
}

// DescendantIDs (used by the events handler to aggregate a controller's events across its whole
// subtree) returns the node itself plus every owner-edge-reachable descendant, sorted. Distinct from
// DescendantPods: it yields the controllers/ReplicaSets too, by id, not just leaf pod identities.
func TestDescendantIDs(t *testing.T) {
	g := Build(decodeFixture(t, ownershipFixture)) // Deployment(dep-uid) -> RS(rs-uid) -> 2 pods

	tests := map[string][]string{
		"dep-uid":    {"dep-uid", "pod1-uid", "pod2-uid", "rs-uid"}, // whole subtree, sorted
		"rs-uid":     {"pod1-uid", "pod2-uid", "rs-uid"},            // the ReplicaSet down
		"pod1-uid":   {"pod1-uid"},                                  // a leaf is just itself
		"absent-uid": {"absent-uid"},                                // unknown id seeds the walk, owns nothing
	}
	for id, want := range tests {
		if got := g.DescendantIDs(id); !slices.Equal(got, want) {
			t.Errorf("DescendantIDs(%q) = %v, want %v", id, got, want)
		}
	}
}

// A pathological ownership cycle (real ownerReferences can't form one, but the walk must not loop
// forever if the graph is ever malformed) terminates and reports each node exactly once.
func TestDescendantIDsCycleGuard(t *testing.T) {
	g := &Graph{
		Nodes: []Node{{ID: "a"}, {ID: "b"}},
		Edges: []Edge{
			{From: "a", To: "b", Type: EdgeOwner},
			{From: "b", To: "a", Type: EdgeOwner},
		},
	}
	if got := g.DescendantIDs("a"); !slices.Equal(got, []string{"a", "b"}) {
		t.Errorf("DescendantIDs over a cycle = %v, want [a b] once each", got)
	}
}

// NodeID resolves an API handler's {kind}/{name} path to a graph node id, matching BOTH kind and
// name (a Pod and a Service of the same name must not collide), and returns "" when absent.
func TestNodeID(t *testing.T) {
	g := Build(decodeFixture(t, ownershipFixture))
	if got := g.NodeID("shop", "Pod", "web-abc-1"); got != "pod1-uid" {
		t.Errorf("NodeID(Pod, web-abc-1) = %q, want pod1-uid", got)
	}
	if got := g.NodeID("shop", "Service", "web"); got != "" {
		t.Errorf("NodeID(Service, web) = %q, want \"\" (kind must match, not just name)", got)
	}
}
