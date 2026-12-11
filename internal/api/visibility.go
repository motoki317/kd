package api

import (
	"slices"

	"k8s.io/apimachinery/pkg/api/meta"
	"k8s.io/apimachinery/pkg/runtime"
	"k8s.io/apimachinery/pkg/runtime/schema"

	"github.com/motoki317/kd/internal/auth"
	"github.com/motoki317/kd/internal/kube/graph"
	"github.com/motoki317/kd/internal/rbac"
)

// Server-side snapshots can include related objects from outside the requested scope.
// Filter before graph traversal, health rollups and metrics joins, not after serialization.
type viewerStore struct {
	Store
	id     auth.Identity
	policy *rbac.Enforcer
	action string
}

func (s *viewerStore) SnapshotNamespace(ns string) []runtime.Object {
	return s.visible(s.Store.SnapshotNamespace(ns))
}

func (s *viewerStore) SnapshotNodesAndPods() []runtime.Object {
	return s.visible(s.Store.SnapshotNodesAndPods())
}

func (s *viewerStore) visible(objs []runtime.Object) []runtime.Object {
	type key struct {
		scope string
		kind  schema.GroupKind
	}
	permitted := map[key]bool{}
	namespaceVisible := map[string]bool{}
	canSeeNamespace := func(ns string) bool {
		v, ok := namespaceVisible[ns]
		if !ok {
			v = s.policy.Enforce(s.id.User, s.id.Groups, ns, "pods", "list")
			namespaceVisible[ns] = v
		}
		return v
	}
	return slices.DeleteFunc(objs, func(obj runtime.Object) bool {
		m, err := meta.Accessor(obj)
		if err != nil {
			return true
		}
		av, kind := graph.GVKOf(obj)
		gk := schema.FromAPIVersionAndKind(av, kind).GroupKind()
		scope := m.GetNamespace()
		if scope == "" {
			scope = ClusterScopeNamespace
		}
		if gk.Group == "" && gk.Kind == "Namespace" && !canSeeNamespace(m.GetName()) {
			return true
		}
		k := key{scope, gk}
		allowed, ok := permitted[k]
		if !ok {
			classes := resourceClasses(kind, gk.Group)
			action := s.action
			if action == "logs" {
				action = "get"
				classes = []string{"logs"}
			}
			allowed = s.policy.EnforceAny(s.id.User, s.id.Groups, scope, classes, action)
			if action == "list" {
				allowed = allowed && canSeeNamespace(scope)
			}
			permitted[k] = allowed
		}
		return !allowed
	})
}
