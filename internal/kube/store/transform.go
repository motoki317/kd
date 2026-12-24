package store

import "k8s.io/apimachinery/pkg/apis/meta/v1/unstructured"

// stripForCache drops fields that kd never reads: CRD schemas alone were most of the heap on a cluster
// with about 95 CRDs. It must stay idempotent, because an informer can transform an object twice.
func stripForCache(obj any) (any, error) {
	u, ok := obj.(*unstructured.Unstructured)
	if !ok {
		return obj, nil
	}
	if md, ok := u.Object["metadata"].(map[string]any); ok {
		delete(md, "managedFields")
		if ann, ok := md["annotations"].(map[string]any); ok {
			delete(ann, "kubectl.kubernetes.io/last-applied-configuration")
			if len(ann) == 0 {
				delete(md, "annotations")
			}
		}
	}
	if u.GetKind() == "CustomResourceDefinition" {
		if spec, ok := u.Object["spec"].(map[string]any); ok {
			if versions, ok := spec["versions"].([]any); ok {
				for _, v := range versions {
					if vm, ok := v.(map[string]any); ok {
						delete(vm, "schema")
					}
				}
			}
		}
	}
	return u, nil
}
