package api

import (
	"encoding/json"
	"net/http"

	corev1 "k8s.io/api/core/v1"
	"k8s.io/apimachinery/pkg/api/meta"
	"k8s.io/apimachinery/pkg/apis/meta/v1/unstructured"
	"k8s.io/apimachinery/pkg/runtime"
	"k8s.io/apimachinery/pkg/runtime/schema"
	"sigs.k8s.io/yaml"

	"github.com/motoki317/kd/internal/kube/graph"
)

// resourceClasses returns the policy classes of a kind: its coarse class and its API group. A rule can
// use either one.
func resourceClasses(kind, group string) []string {
	classes := []string{coarseClass(kind)}
	// The core group is left out, because a rule that lists "" would then match every core kind.
	if group != "" {
		classes = append(classes, group)
	}
	return classes
}

// Every kind without a class of its own, custom resources included, is "workloads".
func coarseClass(kind string) string {
	switch kind {
	case "Pod":
		return "pods"
	case "Node":
		return "nodes"
	case "Event":
		return "events"
	case "Namespace":
		return "namespaces"
	case "Role", "RoleBinding", "ClusterRole", "ClusterRoleBinding", "ServiceAccount":
		return "rbac"
	default:
		return "workloads"
	}
}

func objectNamespace(scope string) string {
	if scope == ClusterScopeNamespace {
		return ""
	}
	return scope
}

func findResource(objs []runtime.Object, namespace, kind, name string) (runtime.Object, bool) {
	for _, obj := range objs {
		if graph.QualifiedKind(graph.GVKOf(obj)) != kind {
			continue
		}
		m, err := meta.Accessor(obj)
		if err != nil {
			continue
		}
		if m.GetNamespace() == namespace && m.GetName() == name {
			return obj, true
		}
	}
	return nil, false
}

// presentable blanks Secret values, because kd's ServiceAccount can read every Secret, and removes
// API server bookkeeping that would dominate the manifest.
func presentable(obj runtime.Object) runtime.Object {
	obj = obj.DeepCopyObject()
	// Typed objects from client-go lack TypeMeta, and a manifest without it cannot be applied.
	if obj.GetObjectKind().GroupVersionKind().Empty() {
		apiVersion, kind := graph.GVKOf(obj)
		obj.GetObjectKind().SetGroupVersionKind(schema.FromAPIVersionAndKind(apiVersion, kind))
	}
	gvk := obj.GetObjectKind().GroupVersionKind()
	if isSecret(gvk) {
		blankSecret(obj)
	}
	if m, err := meta.Accessor(obj); err == nil {
		m.SetManagedFields(nil)
		if ann := m.GetAnnotations(); ann != nil {
			delete(ann, "kubectl.kubernetes.io/last-applied-configuration")
			if len(ann) == 0 {
				ann = nil
			}
			m.SetAnnotations(ann)
		}
	}
	return obj
}

func isSecret(gvk schema.GroupVersionKind) bool {
	return gvk.Group == "" && gvk.Kind == "Secret"
}

func blankSecret(obj runtime.Object) {
	if s, ok := obj.(*corev1.Secret); ok {
		for k := range s.Data {
			s.Data[k] = []byte{}
		}
		s.StringData = nil
		return
	}
	u, ok := obj.(*unstructured.Unstructured)
	if !ok {
		return
	}
	if data, found, _ := unstructured.NestedMap(u.Object, "data"); found {
		blanked := make(map[string]any, len(data))
		for k := range data {
			blanked[k] = ""
		}
		_ = unstructured.SetNestedMap(u.Object, blanked, "data")
	}
	unstructured.RemoveNestedField(u.Object, "stringData")
}

func writeManifest(w http.ResponseWriter, obj runtime.Object, format string) {
	var (
		body []byte
		err  error
		ct   string
	)
	if format == "json" {
		ct = "application/json"
		body, err = json.MarshalIndent(obj, "", "  ")
	} else {
		ct = "application/yaml"
		body, err = yaml.Marshal(obj)
	}
	if err != nil {
		http.Error(w, "encode error", http.StatusInternalServerError)
		return
	}
	w.Header().Set("Content-Type", ct)
	_, _ = w.Write(body)
}
