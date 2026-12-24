package graph

import (
	"reflect"
	"strings"

	appsv1 "k8s.io/api/apps/v1"
	batchv1 "k8s.io/api/batch/v1"
	corev1 "k8s.io/api/core/v1"
	networkingv1 "k8s.io/api/networking/v1"
	policyv1 "k8s.io/api/policy/v1"
	rbacv1 "k8s.io/api/rbac/v1"
	"k8s.io/apimachinery/pkg/apis/meta/v1/unstructured"
	"k8s.io/apimachinery/pkg/runtime"
	"k8s.io/apimachinery/pkg/runtime/schema"
)

// typedFactories lists every kind that has typed logic. The dynamic store yields unstructured objects,
// so a missing kind makes its extractors return nothing live, while typed-fixture tests still pass.
//
// Event is here for GVKOf: the live event list has no TypeMeta, and the API layer authorizes each
// event by its kind.
var typedFactories = map[string]func() runtime.Object{
	"v1/Pod":                                   func() runtime.Object { return &corev1.Pod{} },
	"v1/ReplicationController":                 func() runtime.Object { return &corev1.ReplicationController{} },
	"v1/Service":                               func() runtime.Object { return &corev1.Service{} },
	"v1/Node":                                  func() runtime.Object { return &corev1.Node{} },
	"v1/Namespace":                             func() runtime.Object { return &corev1.Namespace{} },
	"v1/ConfigMap":                             func() runtime.Object { return &corev1.ConfigMap{} },
	"v1/Secret":                                func() runtime.Object { return &corev1.Secret{} },
	"v1/PersistentVolumeClaim":                 func() runtime.Object { return &corev1.PersistentVolumeClaim{} },
	"v1/PersistentVolume":                      func() runtime.Object { return &corev1.PersistentVolume{} },
	"v1/ServiceAccount":                        func() runtime.Object { return &corev1.ServiceAccount{} },
	"v1/Event":                                 func() runtime.Object { return &corev1.Event{} },
	"v1/ResourceQuota":                         func() runtime.Object { return &corev1.ResourceQuota{} },
	"apps/v1/Deployment":                       func() runtime.Object { return &appsv1.Deployment{} },
	"apps/v1/ReplicaSet":                       func() runtime.Object { return &appsv1.ReplicaSet{} },
	"apps/v1/StatefulSet":                      func() runtime.Object { return &appsv1.StatefulSet{} },
	"apps/v1/DaemonSet":                        func() runtime.Object { return &appsv1.DaemonSet{} },
	"batch/v1/Job":                             func() runtime.Object { return &batchv1.Job{} },
	"batch/v1/CronJob":                         func() runtime.Object { return &batchv1.CronJob{} },
	"policy/v1/PodDisruptionBudget":            func() runtime.Object { return &policyv1.PodDisruptionBudget{} },
	"networking.k8s.io/v1/Ingress":             func() runtime.Object { return &networkingv1.Ingress{} },
	"networking.k8s.io/v1/NetworkPolicy":       func() runtime.Object { return &networkingv1.NetworkPolicy{} },
	"rbac.authorization.k8s.io/v1/Role":        func() runtime.Object { return &rbacv1.Role{} },
	"rbac.authorization.k8s.io/v1/RoleBinding": func() runtime.Object { return &rbacv1.RoleBinding{} },
	"rbac.authorization.k8s.io/v1/ClusterRole": func() runtime.Object { return &rbacv1.ClusterRole{} },
	"rbac.authorization.k8s.io/v1/ClusterRoleBinding": func() runtime.Object { return &rbacv1.ClusterRoleBinding{} },
}

type typedGVK struct{ kind, apiVersion string }

var typeToGVK = func() map[reflect.Type]typedGVK {
	m := make(map[reflect.Type]typedGVK, len(typedFactories))
	for key, factory := range typedFactories {
		// The apiVersion can contain a slash ("apps/v1").
		i := strings.LastIndex(key, "/")
		m[reflect.TypeOf(factory())] = typedGVK{kind: key[i+1:], apiVersion: key[:i]}
	}
	return m
}()

func kindFromType(obj runtime.Object) (kind, apiVersion string) {
	gvk := typeToGVK[reflect.TypeOf(obj)]
	return gvk.kind, gvk.apiVersion
}

func AsTypedSlice(objs []runtime.Object) []runtime.Object {
	if objs == nil {
		return nil
	}
	out := make([]runtime.Object, len(objs))
	for i, o := range objs {
		out[i] = toTyped(o)
	}
	return out
}

func gvkKey(gvk schema.GroupVersionKind) string {
	return gvk.GroupVersion().String() + "/" + gvk.Kind
}

func toTyped(obj runtime.Object) runtime.Object {
	u, ok := obj.(*unstructured.Unstructured)
	if !ok {
		return obj
	}
	factory, known := typedFactories[gvkKey(u.GroupVersionKind())]
	if !known {
		return obj
	}
	dst := factory()
	if err := runtime.DefaultUnstructuredConverter.FromUnstructured(u.Object, dst); err != nil {
		// Keep a node for a malformed object.
		return obj
	}
	return dst
}
