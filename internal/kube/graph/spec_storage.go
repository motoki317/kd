package graph

import (
	"sort"
	"strings"

	corev1 "k8s.io/api/core/v1"
	"k8s.io/apimachinery/pkg/apis/meta/v1/unstructured"
	"k8s.io/apimachinery/pkg/runtime"
)

// dataKeys must never return values, because a Secret's are sensitive.
func dataKeys(obj runtime.Object) []string {
	sizes := map[string]int{}
	switch o := obj.(type) {
	case *corev1.ConfigMap:
		for k, v := range o.Data {
			sizes[k] = len(v)
		}
		for k, v := range o.BinaryData {
			sizes[k] = len(v)
		}
	case *corev1.Secret:
		for k, v := range o.Data {
			sizes[k] = len(v)
		}
		for k, v := range o.StringData {
			sizes[k] = len(v)
		}
	default:
		return nil
	}
	if len(sizes) == 0 {
		return nil
	}
	keys := make([]string, 0, len(sizes))
	for k := range sizes {
		keys = append(keys, k)
	}
	sort.Strings(keys)
	out := make([]string, len(keys))
	for i, k := range keys {
		out[i] = k + " · " + humanizeBytes(int64(sizes[k]))
	}
	return out
}

// The controller fills status later, so a new quota falls back to spec.hard.
func quotaUsage(obj runtime.Object) []string {
	q, ok := obj.(*corev1.ResourceQuota)
	if !ok {
		return nil
	}
	hard := q.Status.Hard
	if len(hard) == 0 {
		hard = q.Spec.Hard
	}
	if len(hard) == 0 {
		return nil
	}
	names := make([]string, 0, len(hard))
	for name := range hard {
		names = append(names, string(name))
	}
	sort.Strings(names)
	out := make([]string, len(names))
	for i, name := range names {
		used := "0"
		if u, ok := q.Status.Used[corev1.ResourceName(name)]; ok {
			used = u.String()
		}
		h := hard[corev1.ResourceName(name)]
		out[i] = name + " · " + used + " / " + h.String()
	}
	return out
}

func accessModeShort(m corev1.PersistentVolumeAccessMode) string {
	switch m {
	case corev1.ReadWriteOnce:
		return "RWO"
	case corev1.ReadOnlyMany:
		return "ROX"
	case corev1.ReadWriteMany:
		return "RWX"
	case corev1.ReadWriteOncePod:
		return "RWOP"
	}
	return string(m)
}

func accessModes(obj runtime.Object) string {
	var modes []corev1.PersistentVolumeAccessMode
	switch o := obj.(type) {
	case *corev1.PersistentVolumeClaim:
		modes = o.Spec.AccessModes
	case *corev1.PersistentVolume:
		modes = o.Spec.AccessModes
	default:
		return ""
	}
	seen := map[string]bool{}
	var out []string
	for _, m := range modes {
		s := accessModeShort(m)
		if !seen[s] {
			seen[s] = true
			out = append(out, s)
		}
	}
	return strings.Join(out, "/")
}

func storageClass(obj runtime.Object) string {
	switch o := obj.(type) {
	case *corev1.PersistentVolumeClaim:
		if o.Spec.StorageClassName != nil {
			return *o.Spec.StorageClassName
		}
	case *corev1.PersistentVolume:
		return o.Spec.StorageClassName
	}
	return ""
}

func asStorageClass(obj runtime.Object) *unstructured.Unstructured {
	return asUnstructuredKind(obj, "StorageClass")
}

func storageClassProvisioner(obj runtime.Object) string {
	if u := asStorageClass(obj); u != nil {
		s, _, _ := unstructured.NestedString(u.Object, "provisioner")
		return s
	}
	return ""
}

func storageClassSummary(obj runtime.Object) string {
	u := asStorageClass(obj)
	if u == nil {
		return ""
	}
	provisioner, _, _ := unstructured.NestedString(u.Object, "provisioner")
	if provisioner == "" {
		return ""
	}
	if u.GetAnnotations()["storageclass.kubernetes.io/is-default-class"] == "true" {
		return provisioner + " · default"
	}
	return provisioner
}

// Delete is the API default.
func storageClassReclaim(obj runtime.Object) string {
	if u := asStorageClass(obj); u != nil {
		if s, found, _ := unstructured.NestedString(u.Object, "reclaimPolicy"); found {
			return s
		}
		return "Delete"
	}
	return ""
}

// Immediate is the API default.
func storageClassBinding(obj runtime.Object) string {
	if u := asStorageClass(obj); u != nil {
		if s, found, _ := unstructured.NestedString(u.Object, "volumeBindingMode"); found {
			return s
		}
		return "Immediate"
	}
	return ""
}

func storageClassExpandable(obj runtime.Object) bool {
	if u := asStorageClass(obj); u != nil {
		b, _, _ := unstructured.NestedBool(u.Object, "allowVolumeExpansion")
		return b
	}
	return false
}

// Opaque is the API default.
func secretType(obj runtime.Object) string {
	s, ok := obj.(*corev1.Secret)
	if !ok {
		return ""
	}
	if s.Type == "" {
		return string(corev1.SecretTypeOpaque)
	}
	return string(s.Type)
}
