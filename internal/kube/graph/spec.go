package graph

// To add a fact about a kind:
//  1. Extract it in spec_<domain>.go. Routing tables dispatch in spec_routing.go.
//  2. Add the Node field and its assignment in build.go. If zero has a meaning, use a string, because
//     omitempty drops a zero.
//  3. Add the KNode field in web/src/types.ts and its chip or row in web/src/components/KindFacts.tsx.
//  4. For a typed extractor, add the kind to typedFactories in unstructured.go.
//
// Never expose Secret values, only key names and sizes. For a CR, check each path against
// `kubectl get -o json`: the drawer's YAML view flattens indentation, so a fixture copied from it can
// pass while the live field stays empty.

import (
	"fmt"
	"slices"
	"sort"
	"strings"

	metav1 "k8s.io/apimachinery/pkg/apis/meta/v1"
	"k8s.io/apimachinery/pkg/apis/meta/v1/unstructured"
	"k8s.io/apimachinery/pkg/runtime"
)

func labelMapString(m map[string]string) string {
	if len(m) == 0 {
		return ""
	}
	keys := make([]string, 0, len(m))
	for k := range m {
		keys = append(keys, k)
	}
	sort.Strings(keys)
	parts := make([]string, 0, len(keys))
	for _, k := range keys {
		parts = append(parts, k+"="+m[k])
	}
	return strings.Join(parts, ", ")
}

func intStrString(v any) string {
	switch p := v.(type) {
	case string:
		return p
	case int64:
		return fmt.Sprintf("%d", p)
	case float64:
		return fmt.Sprintf("%d", int64(p))
	}
	return ""
}

// asUnstructuredKind does not check the group. Check it for a kind name that several operators use.
func asUnstructuredKind(obj runtime.Object, kinds ...string) *unstructured.Unstructured {
	u, ok := obj.(*unstructured.Unstructured)
	if !ok {
		return nil
	}
	if slices.Contains(kinds, u.GetKind()) {
		return u
	}
	return nil
}

// nestedNum accepts int64 from the API server and float64 from a JSON round-trip.
func nestedNum(obj map[string]any, path ...string) (int64, bool) {
	if v, ok, _ := unstructured.NestedInt64(obj, path...); ok {
		return v, true
	}
	if v, ok, _ := unstructured.NestedFloat64(obj, path...); ok {
		return int64(v), true
	}
	return 0, false
}

func selectorSummary(sel *metav1.LabelSelector) string {
	if sel == nil || (len(sel.MatchLabels) == 0 && len(sel.MatchExpressions) == 0) {
		return "all pods"
	}
	keys := make([]string, 0, len(sel.MatchLabels))
	for k := range sel.MatchLabels {
		keys = append(keys, k)
	}
	sort.Strings(keys)
	parts := make([]string, 0, len(keys)+len(sel.MatchExpressions))
	for _, k := range keys {
		parts = append(parts, k+"="+sel.MatchLabels[k])
	}
	for _, e := range sel.MatchExpressions {
		if len(e.Values) == 0 {
			parts = append(parts, e.Key+" "+strings.ToLower(string(e.Operator)))
		} else {
			parts = append(parts, fmt.Sprintf("%s %s (%s)", e.Key, strings.ToLower(string(e.Operator)), strings.Join(e.Values, ",")))
		}
	}
	return strings.Join(parts, ", ")
}
