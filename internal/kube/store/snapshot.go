package store

import (
	"k8s.io/apimachinery/pkg/apis/meta/v1/unstructured"
	"k8s.io/apimachinery/pkg/runtime"
	"k8s.io/client-go/tools/cache"

	"github.com/motoki317/kd/internal/kube"
)

// listResources copies the list, so that callers can iterate without holding c.mu.
func (c *Cache) listResources() []Resource {
	c.mu.Lock()
	defer c.mu.Unlock()
	out := make([]Resource, 0, len(c.resources))
	for _, r := range c.resources {
		out = append(out, r)
	}
	return out
}

func appendObjects(out []runtime.Object, objects []any) []runtime.Object {
	for _, obj := range objects {
		if o, ok := obj.(runtime.Object); ok {
			out = append(out, o)
		}
	}
	return out
}

// SnapshotNamespace returns the namespace's objects and the cluster-scoped objects related to them (see
// docs/ADR/20260528-dynamic-informers-and-cluster-scope.md), or all cluster-scoped ones for kube.ClusterScope.
func (c *Cache) SnapshotNamespace(namespace string) []runtime.Object {
	if namespace == kube.ClusterScope {
		var out []runtime.Object
		for _, r := range c.listResources() {
			if !r.Namespaced {
				out = appendObjects(out, r.Informer.GetIndexer().List())
			}
		}
		return out
	}
	resources := c.listResources()

	var out []runtime.Object
	for _, r := range resources {
		if !r.Namespaced {
			continue
		}
		objs, err := r.Informer.GetIndexer().ByIndex(cache.NamespaceIndex, namespace)
		if err != nil {
			continue
		}
		out = appendObjects(out, objs)
	}
	out = appendRideAlong(out, resources)
	return out
}

// SnapshotNodesAndPods covers every namespace, because one namespace's pods cannot show a node's real load.
func (c *Cache) SnapshotNodesAndPods() []runtime.Object {
	c.mu.Lock()
	nodes, hasNodes := c.resources[nodesGVR]
	pods, hasPods := c.resources[podsGVR]
	c.mu.Unlock()

	var out []runtime.Object
	add := func(r Resource, ok bool) {
		if !ok {
			return
		}
		out = appendObjects(out, r.Informer.GetIndexer().List())
	}
	add(nodes, hasNodes)
	add(pods, hasPods)
	return out
}

// Include cluster-scoped endpoints so namespace relationship edges have both ends. A Pod's Node
// belongs in the capacity view, not as an isolated card in the namespace graph.
func appendRideAlong(out []runtime.Object, resources []Resource) []runtime.Object {
	if len(out) == 0 {
		return out
	}
	wantUIDs := map[string]bool{}
	wantPVNames := map[string]bool{}
	wantClusterRoles := map[string]bool{}
	saKeys := map[string]bool{} // "namespace/name"
	have := map[string]bool{}
	for _, obj := range out {
		u, ok := obj.(*unstructured.Unstructured)
		if !ok {
			continue
		}
		if uid := string(u.GetUID()); uid != "" {
			have[uid] = true
		}
		for _, or := range u.GetOwnerReferences() {
			if or.UID != "" {
				wantUIDs[string(or.UID)] = true
			}
		}
		switch u.GetKind() {
		case "PersistentVolumeClaim":
			if name, found, _ := unstructured.NestedString(u.Object, "spec", "volumeName"); found && name != "" {
				wantPVNames[name] = true
			}
		case "ServiceAccount":
			saKeys[u.GetNamespace()+"/"+u.GetName()] = true
		case "RoleBinding":
			if name := clusterRoleRefName(u); name != "" {
				wantClusterRoles[name] = true
			}
		}
	}
	if len(wantUIDs) == 0 && len(wantPVNames) == 0 && len(wantClusterRoles) == 0 && len(saKeys) == 0 {
		return out
	}
	add := func(obj any) {
		u, ok := obj.(*unstructured.Unstructured)
		if !ok {
			return
		}
		uid := string(u.GetUID())
		if have[uid] {
			return
		}
		have[uid] = true
		out = append(out, u)
	}
	// This pass also collects ClusterRole names, so it must finish before the pass that resolves them.
	for _, r := range resources {
		if r.Namespaced {
			continue
		}
		idx := r.Informer.GetIndexer()
		for uid := range wantUIDs {
			objs, err := idx.ByIndex(uidIndex, uid)
			if err != nil {
				continue
			}
			for _, obj := range objs {
				add(obj)
			}
		}
		if r.Kind == "PersistentVolume" {
			for name := range wantPVNames {
				if obj, exists, _ := idx.GetByKey(name); exists {
					add(obj)
				}
			}
		}
		if r.Kind == "ClusterRoleBinding" && len(saKeys) > 0 {
			for _, obj := range idx.List() {
				u, ok := obj.(*unstructured.Unstructured)
				if !ok || !bindsServiceAccount(u, saKeys) {
					continue
				}
				add(u)
				if name := clusterRoleRefName(u); name != "" {
					wantClusterRoles[name] = true
				}
			}
		}
	}
	if len(wantClusterRoles) > 0 {
		for _, r := range resources {
			if r.Namespaced || r.Kind != "ClusterRole" {
				continue
			}
			idx := r.Informer.GetIndexer()
			for name := range wantClusterRoles {
				if obj, exists, _ := idx.GetByKey(name); exists {
					add(obj)
				}
			}
		}
	}
	return out
}

// A RoleBinding can also refer to a namespaced Role, for which this returns "".
func clusterRoleRefName(u *unstructured.Unstructured) string {
	if kind, _, _ := unstructured.NestedString(u.Object, "roleRef", "kind"); kind != "ClusterRole" {
		return ""
	}
	name, _, _ := unstructured.NestedString(u.Object, "roleRef", "name")
	return name
}

func bindsServiceAccount(u *unstructured.Unstructured, saKeys map[string]bool) bool {
	subjects, _, _ := unstructured.NestedSlice(u.Object, "subjects")
	for _, s := range subjects {
		m, ok := s.(map[string]any)
		if !ok {
			continue
		}
		if kind, _, _ := unstructured.NestedString(m, "kind"); kind != "ServiceAccount" {
			continue
		}
		sns, _, _ := unstructured.NestedString(m, "namespace")
		sname, _, _ := unstructured.NestedString(m, "name")
		if saKeys[sns+"/"+sname] {
			return true
		}
	}
	return false
}
