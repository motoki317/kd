package graph

import (
	"strings"

	"k8s.io/apimachinery/pkg/apis/meta/v1/unstructured"
)

// References outside ownerReferences come from two sources: rules for common vendor schemas
// (crdRefRules), then a scan for the {name, kind, …} shape that most other CRDs use.

type crdRefRule struct {
	fromGroup string
	fromKind  string
	// jsonPath is relative to spec and cannot go through arrays.
	jsonPath []string
	// toKind must be a namespaced kind: the target resolves only in the referrer's namespace, and a
	// namespace snapshot never includes a ClusterIssuer or ClusterSecretStore for a reference.
	toKind string
	// skipIfOwned prevents a second parent. A CronWorkflow owns its Workflows and has the same template
	// reference, so the tree is template → cron → workflows.
	skipIfOwned bool
}

var crdRefRules = []crdRefRule{
	{fromGroup: "argoproj.io", fromKind: "Workflow",
		jsonPath: []string{"workflowTemplateRef", "name"},
		toKind:   "WorkflowTemplate.argoproj.io", skipIfOwned: true},
	{fromGroup: "argoproj.io", fromKind: "CronWorkflow",
		jsonPath: []string{"workflowSpec", "workflowTemplateRef", "name"},
		toKind:   "WorkflowTemplate.argoproj.io"},
	{fromGroup: "cert-manager.io", fromKind: "Certificate",
		jsonPath: []string{"issuerRef", "name"},
		toKind:   "Issuer.cert-manager.io"},
	{fromGroup: "cert-manager.io", fromKind: "Certificate",
		jsonPath: []string{"secretName"},
		toKind:   "Secret"},
	{fromGroup: "external-secrets.io", fromKind: "ExternalSecret",
		jsonPath: []string{"secretStoreRef", "name"},
		toKind:   "SecretStore.external-secrets.io"},
	{fromGroup: "external-secrets.io", fromKind: "ExternalSecret",
		jsonPath: []string{"target", "name"},
		toKind:   "Secret"},
	{fromGroup: "argoproj.io", fromKind: "Application",
		jsonPath: []string{"project"},
		toKind:   "AppProject.argoproj.io"},
}

func hasControllerOwner(u *unstructured.Unstructured) bool {
	for _, or := range u.GetOwnerReferences() {
		if or.Controller != nil && *or.Controller {
			return true
		}
	}
	return false
}

func (b *edgeBuilder) curatedRefEdges(fromID string, u *unstructured.Unstructured) {
	gvk := u.GroupVersionKind()
	owned := hasControllerOwner(u)
	for _, rule := range crdRefRules {
		if rule.fromGroup != gvk.Group || rule.fromKind != gvk.Kind {
			continue
		}
		if rule.skipIfOwned && owned {
			continue
		}
		path := append([]string{"spec"}, rule.jsonPath...)
		name, found, _ := unstructured.NestedString(u.Object, path...)
		if !found || name == "" {
			continue
		}
		path[len(path)-1] = "kind"
		if kind, _, _ := unstructured.NestedString(u.Object, path...); kind != "" && !strings.HasPrefix(rule.toKind, kind+".") {
			continue // for example, a ClusterIssuer that shares the Issuer's name
		}
		path[len(path)-1] = "clusterScope"
		if clusterScoped, _, _ := unstructured.NestedBool(u.Object, path...); clusterScoped {
			continue // Argo's flag for a ClusterWorkflowTemplate
		}
		b.link(fromID, EdgeRefers, rule.toKind, u.GetNamespace(), name)
	}
}

// conventionRefEdges links every {name, kind} map in spec, so that vendor *Ref fields need no rule.
// maxDepth stops it on a pathological object.
func (b *edgeBuilder) conventionRefEdges(fromID string, u *unstructured.Unstructured) {
	spec, found, err := unstructured.NestedFieldNoCopy(u.Object, "spec")
	if err != nil || !found {
		return
	}
	const maxDepth = 8
	var walk func(node any, depth int)
	walk = func(node any, depth int) {
		if depth > maxDepth {
			return
		}
		switch v := node.(type) {
		case map[string]any:
			if ref, ok := asConventionRef(v); ok {
				toKind, toNS, toName := ref.kind, ref.namespace, ref.name
				if toNS == "" {
					toNS = u.GetNamespace()
				}
				if toKind == "" {
					return // a name alone is too ambiguous to link
				}
				group, explicit := v["apiGroup"].(string)
				if !explicit {
					group, explicit = v["group"].(string) // cert-manager and Gateway API
				}
				if explicit {
					if group != "" {
						toKind += "." + group
					}
					b.link(fromID, EdgeRefers, toKind, toNS, toName)
				} else if version, explicit := v["apiVersion"].(string); explicit {
					b.link(fromID, EdgeRefers, QualifiedKind(version, toKind), toNS, toName)
				} else if to := b.idx.unique[indexKey(toKind, toNS, toName)]; to != "" {
					b.add(Edge{From: fromID, To: to, Type: EdgeRefers})
				}
				return
			}
			for _, child := range v {
				walk(child, depth+1)
			}
		case []any:
			for _, child := range v {
				walk(child, depth+1)
			}
		}
	}
	walk(spec, 0)
}

type conventionRef struct{ kind, name, namespace string }

func asConventionRef(m map[string]any) (conventionRef, bool) {
	name, _ := m["name"].(string)
	if name == "" {
		return conventionRef{}, false
	}
	// A map with one of these keys is an object inside the CR, not a reference.
	for _, blocker := range []string{"spec", "status", "metadata", "data"} {
		if _, has := m[blocker]; has {
			return conventionRef{}, false
		}
	}
	ref := conventionRef{name: name}
	if k, ok := m["kind"].(string); ok {
		ref.kind = k
	}
	if ns, ok := m["namespace"].(string); ok {
		ref.namespace = ns
	}
	// A name with a value is a parameter, such as a Workflow argument.
	if _, hasValue := m["value"]; hasValue && ref.kind == "" {
		return conventionRef{}, false
	}
	return ref, true
}
