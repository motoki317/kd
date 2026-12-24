package graph

import (
	"reflect"
	"testing"

	corev1 "k8s.io/api/core/v1"
	"k8s.io/apimachinery/pkg/apis/meta/v1/unstructured"
	"k8s.io/apimachinery/pkg/runtime"
)

// The dynamic informers yield unstructured objects, but the other fixtures decode to typed ones.
func TestBuildUnstructuredParity(t *testing.T) {
	typed := decodeFixture(t, ownershipFixture)
	uns := toUnstructuredSlice(t, typed)
	wantG := Build(typed)
	gotG := Build(uns)

	if !reflect.DeepEqual(gotG, wantG) {
		t.Errorf("Build(unstructured) != Build(typed)\ngot:  %#v\nwant: %#v", gotG, wantG)
	}
}

func TestPersistentVolumeUnstructuredRoundTrip(t *testing.T) {
	pvU := &unstructured.Unstructured{Object: map[string]any{
		"apiVersion": "v1",
		"kind":       "PersistentVolume",
		"metadata":   map[string]any{"name": "pv-1", "uid": "pv-uid"},
		"spec": map[string]any{
			"capacity": map[string]any{"storage": "20Gi"},
		},
		"status": map[string]any{"phase": "Bound"},
	}}
	g := Build([]runtime.Object{pvU})
	if len(g.Nodes) != 1 {
		t.Fatalf("PV Build: got %d nodes, want 1", len(g.Nodes))
	}
	n := g.Nodes[0]
	if n.Kind != "PersistentVolume" {
		t.Errorf("PV node.Kind = %q, want PersistentVolume", n.Kind)
	}
	if n.Health != HealthHealthy {
		t.Errorf("PV health = %q, want Healthy (Bound phase)", n.Health)
	}
	if n.Status != "Bound 20Gi" {
		t.Errorf("PV status = %q, want \"Bound 20Gi\"", n.Status)
	}
}

func TestAsTypedSlice(t *testing.T) {
	podU := &unstructured.Unstructured{Object: map[string]any{
		"apiVersion": "v1", "kind": "Pod",
		"metadata": map[string]any{"name": "web", "namespace": "shop", "uid": "pod-uid"},
		"status":   map[string]any{"phase": "Running"},
	}}
	crU := &unstructured.Unstructured{Object: map[string]any{
		"apiVersion": "argoproj.io/v1alpha1", "kind": "Workflow",
		"metadata": map[string]any{"name": "wf", "namespace": "shop", "uid": "wf-uid"},
	}}
	alreadyTyped := &corev1.Service{}
	in := []runtime.Object{podU, crU, alreadyTyped}

	out := AsTypedSlice(in)
	if len(out) != 3 {
		t.Fatalf("AsTypedSlice len = %d, want 3", len(out))
	}
	if _, ok := out[0].(*corev1.Pod); !ok {
		t.Errorf("known unstructured Pod = %T, want *corev1.Pod", out[0])
	}
	if u, ok := out[1].(*unstructured.Unstructured); !ok || u != crU {
		t.Errorf("unknown CR = %T (want the same *Unstructured passed through)", out[1])
	}
	if out[2] != alreadyTyped {
		t.Error("an already-typed object must pass through by identity")
	}
	if in[0] != podU {
		t.Error("AsTypedSlice mutated its input slice")
	}
	if AsTypedSlice(nil) != nil {
		t.Error("AsTypedSlice(nil) must be nil")
	}
}

func toUnstructuredSlice(t *testing.T, typed []runtime.Object) []runtime.Object {
	t.Helper()
	out := make([]runtime.Object, 0, len(typed))
	for _, obj := range typed {
		m, err := runtime.DefaultUnstructuredConverter.ToUnstructured(obj)
		if err != nil {
			t.Fatalf("ToUnstructured: %v", err)
		}
		// The converter leaves out apiVersion and kind when TypeMeta is empty, as in decoded fixtures.
		u := &unstructured.Unstructured{Object: m}
		if u.GetKind() == "" {
			apiVersion, kind := GVKOf(obj)
			u.SetAPIVersion(apiVersion)
			u.SetKind(kind)
		}
		out = append(out, u)
	}
	return out
}
