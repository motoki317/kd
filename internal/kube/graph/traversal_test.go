package graph

import (
	"slices"
	"testing"
)

func TestDescendantPods(t *testing.T) {
	g := Build(decodeFixture(t, ownershipFixture)) // Deployment → ReplicaSet → 2 pods
	bothPods := []PodIdentity{{Namespace: "shop", Name: "web-abc-1"}, {Namespace: "shop", Name: "web-abc-2"}}

	tests := map[string][]PodIdentity{
		"dep-uid":    bothPods,
		"rs-uid":     bothPods,
		"pod1-uid":   {{Namespace: "shop", Name: "web-abc-1"}},
		"absent-uid": nil,
	}
	for id, want := range tests {
		if got := g.DescendantPods(id); !slices.Equal(got, want) {
			t.Errorf("DescendantPods(%q) = %v, want %v", id, got, want)
		}
	}
}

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

func TestDescendantIDs(t *testing.T) {
	g := Build(decodeFixture(t, ownershipFixture)) // Deployment → ReplicaSet → 2 pods

	tests := map[string][]string{
		"dep-uid":    {"dep-uid", "pod1-uid", "pod2-uid", "rs-uid"},
		"rs-uid":     {"pod1-uid", "pod2-uid", "rs-uid"},
		"pod1-uid":   {"pod1-uid"},
		"absent-uid": {"absent-uid"}, // an unknown ID still returns itself
	}
	for id, want := range tests {
		if got := g.DescendantIDs(id); !slices.Equal(got, want) {
			t.Errorf("DescendantIDs(%q) = %v, want %v", id, got, want)
		}
	}
}

// ownerReferences should not form a cycle, but one must not hang the walk.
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

func TestNodeID(t *testing.T) {
	g := Build(decodeFixture(t, ownershipFixture))
	if got := g.NodeID("shop", "Pod", "web-abc-1"); got != "pod1-uid" {
		t.Errorf("NodeID(Pod, web-abc-1) = %q, want pod1-uid", got)
	}
	if got := g.NodeID("shop", "Service", "web"); got != "" {
		t.Errorf("NodeID(Service, web) = %q, want \"\" (kind must match, not just name)", got)
	}
}
