package graph

import (
	"slices"

	corev1 "k8s.io/api/core/v1"
	networkingv1 "k8s.io/api/networking/v1"
	policyv1 "k8s.io/api/policy/v1"
	rbacv1 "k8s.io/api/rbac/v1"
	metav1 "k8s.io/apimachinery/pkg/apis/meta/v1"
	"k8s.io/apimachinery/pkg/apis/meta/v1/unstructured"
	"k8s.io/apimachinery/pkg/labels"
	"k8s.io/apimachinery/pkg/runtime"
	"k8s.io/apimachinery/pkg/util/intstr"
)

// index resolves names only to nodes in the graph, so no edge dangles. byKey needs a group-qualified
// kind. unique takes a bare kind and holds "" when several groups share it.
type index struct {
	byKey  map[string]string
	unique map[string]string
}

func newIndex(nodes []Node) *index {
	idx := &index{byKey: make(map[string]string, len(nodes)), unique: make(map[string]string, len(nodes))}
	for _, n := range nodes {
		idx.byKey[indexKey(QualifiedKind(n.APIVersion, n.Kind), n.Namespace, n.Name)] = n.ID
		key := indexKey(n.Kind, n.Namespace, n.Name)
		if _, exists := idx.unique[key]; exists {
			idx.unique[key] = ""
		} else {
			idx.unique[key] = n.ID
		}
	}
	return idx
}

func indexKey(kind, namespace, name string) string {
	return kind + "|" + namespace + "|" + name
}

func (i *index) id(kind, namespace, name string) (string, bool) {
	id, ok := i.byKey[indexKey(kind, namespace, name)]
	return id, ok
}

type edgeBuilder struct {
	idx       *index
	edges     []Edge
	seen      map[Edge]bool
	endpoints map[string]*Endpoints  // by Service node ID
	pods      map[string]*corev1.Pod // by "namespace/name"
}

func (b *edgeBuilder) add(e Edge) {
	if b.seen[e] {
		return
	}
	b.seen[e] = true
	b.edges = append(b.edges, e)
}

// link skips the edge when either end is not in the graph.
func (b *edgeBuilder) link(fromID string, typ EdgeType, toKind, toNamespace, toName string) {
	toID, ok := b.idx.id(toKind, toNamespace, toName)
	if !ok || fromID == "" {
		return
	}
	b.add(Edge{From: fromID, To: toID, Type: typ})
}

func buildEdges(nodes []Node, objs []runtime.Object, idx *index) ([]Edge, map[string]*Endpoints) {
	b := &edgeBuilder{idx: idx, seen: map[Edge]bool{}, endpoints: map[string]*Endpoints{}, pods: map[string]*corev1.Pod{}}
	// serviceEdges needs container port names, which Node does not carry.
	for _, obj := range objs {
		if p, ok := obj.(*corev1.Pod); ok {
			b.pods[p.Namespace+"/"+p.Name] = p
		}
	}

	uids := make(map[string]bool, len(nodes))
	for _, n := range nodes {
		uids[n.ID] = true
	}
	for _, n := range nodes {
		for _, ownerUID := range n.OwnerUIDs {
			if uids[ownerUID] {
				b.add(Edge{From: ownerUID, To: n.ID, Type: EdgeOwner})
			}
		}
	}

	for _, obj := range objs {
		kind, av, m, ok := describe(obj)
		if !ok {
			continue
		}
		id, ok := idx.id(QualifiedKind(av, kind), m.GetNamespace(), m.GetName())
		if !ok {
			continue
		}
		ns := m.GetNamespace()
		switch o := obj.(type) {
		case *corev1.Pod:
			b.podEdges(id, ns, o)
		case *corev1.Service:
			b.serviceEdges(id, ns, o, nodes)
		case *networkingv1.Ingress:
			b.ingressEdges(id, ns, o)
		case *policyv1.PodDisruptionBudget:
			b.pdbEdges(id, ns, o, nodes)
		case *networkingv1.NetworkPolicy:
			b.networkPolicyEdges(id, ns, o, nodes)
		case *corev1.PersistentVolumeClaim:
			// Also a `mounts` edge, so that the Volumes view shows the chain Pod → PVC → PV.
			if o.Spec.VolumeName != "" {
				b.link(id, EdgeMounts, "PersistentVolume", "", o.Spec.VolumeName)
			}
		case *rbacv1.RoleBinding:
			b.link(id, EdgeBinds, o.RoleRef.Kind+"."+rbacv1.GroupName, roleRefNamespace(o.RoleRef, ns), o.RoleRef.Name)
			b.subjectEdges(id, ns, o.Subjects)
		case *rbacv1.ClusterRoleBinding:
			b.link(id, EdgeBinds, o.RoleRef.Kind+"."+rbacv1.GroupName, "", o.RoleRef.Name)
			b.subjectEdges(id, "", o.Subjects)
		case *unstructured.Unstructured:
			// Backends are all that a route references. The convention scanner would miss the usual
			// kind-less backendRef and repeat an explicit one as EdgeRefers.
			if isGatewayRoute(o) {
				b.gatewayRouteEdges(id, ns, o)
				break
			}
			if o.GetKind() == "IngressRoute" && isTraefik(o) {
				b.traefikIngressRouteEdges(id, ns, o)
				break
			}
			if o.GetKind() == "ServiceMonitor" || o.GetKind() == "VMServiceScrape" {
				b.scrapeEdges(id, ns, o, nodes)
				break
			}
			b.curatedRefEdges(id, o)
			b.conventionRefEdges(id, o)
		}
	}
	return b.edges, b.endpoints
}

func (b *edgeBuilder) podEdges(id, ns string, p *corev1.Pod) {
	if p.Spec.NodeName != "" {
		b.link(id, EdgeScheduledOn, "Node", "", p.Spec.NodeName)
	}
	if sa := p.Spec.ServiceAccountName; sa != "" {
		b.link(id, EdgeUsesServiceAccount, "ServiceAccount", ns, sa)
	}
	for _, v := range p.Spec.Volumes {
		switch {
		case v.ConfigMap != nil:
			b.link(id, EdgeMounts, "ConfigMap", ns, v.ConfigMap.Name)
		case v.Secret != nil:
			b.link(id, EdgeMounts, "Secret", ns, v.Secret.SecretName)
		case v.PersistentVolumeClaim != nil:
			b.link(id, EdgeMounts, "PersistentVolumeClaim", ns, v.PersistentVolumeClaim.ClaimName)
		case v.Projected != nil:
			for _, src := range v.Projected.Sources {
				if src.ConfigMap != nil {
					b.link(id, EdgeMounts, "ConfigMap", ns, src.ConfigMap.Name)
				}
				if src.Secret != nil {
					b.link(id, EdgeMounts, "Secret", ns, src.Secret.Name)
				}
			}
		}
	}
	for _, c := range slices.Concat(p.Spec.InitContainers, p.Spec.Containers) {
		b.containerRefs(id, ns, c)
	}
}

func (b *edgeBuilder) containerRefs(id, ns string, c corev1.Container) {
	for _, ef := range c.EnvFrom {
		if ef.ConfigMapRef != nil {
			b.link(id, EdgeMounts, "ConfigMap", ns, ef.ConfigMapRef.Name)
		}
		if ef.SecretRef != nil {
			b.link(id, EdgeMounts, "Secret", ns, ef.SecretRef.Name)
		}
	}
	for _, e := range c.Env {
		if e.ValueFrom == nil {
			continue
		}
		if r := e.ValueFrom.ConfigMapKeyRef; r != nil {
			b.link(id, EdgeMounts, "ConfigMap", ns, r.Name)
		}
		if r := e.ValueFrom.SecretKeyRef; r != nil {
			b.link(id, EdgeMounts, "Secret", ns, r.Name)
		}
	}
}

func (b *edgeBuilder) serviceEdges(id, ns string, svc *corev1.Service, nodes []Node) {
	// Kubernetes ignores the selector of an ExternalName service, but `kubectl create service
	// externalname` writes one.
	if svc.Spec.Type == corev1.ServiceTypeExternalName {
		return
	}
	if len(svc.Spec.Selector) == 0 {
		return // endpoints are managed externally
	}
	// A named targetPort routes only to pods whose containers declare that name. Without this check, a
	// Service with a mistyped name looks ready although Kubernetes created no endpoint.
	var namedPorts []string
	hasNumeric := false
	for _, p := range svc.Spec.Ports {
		if p.TargetPort.Type == intstr.String {
			namedPorts = append(namedPorts, p.TargetPort.StrVal)
		} else {
			hasNumeric = true
		}
	}
	ep := &Endpoints{}
	resolved := map[string]bool{}
	for _, n := range nodes {
		if QualifiedKind(n.APIVersion, n.Kind) == "Pod" && n.Namespace == ns && labelsMatch(svc.Spec.Selector, n.Labels) {
			b.add(Edge{From: id, To: n.ID, Type: EdgeSelects})
			pod := b.pods[ns+"/"+n.Name]
			if pod != nil && (pod.Status.Phase == corev1.PodSucceeded || pod.Status.Phase == corev1.PodFailed) {
				continue // Kubernetes never makes a finished pod an endpoint
			}
			ep.Total++
			contributes := hasNumeric || len(namedPorts) == 0
			if pod != nil {
				for _, c := range slices.Concat(pod.Spec.InitContainers, pod.Spec.Containers) {
					for _, cp := range c.Ports {
						if cp.Name != "" && slices.Contains(namedPorts, cp.Name) {
							resolved[cp.Name] = true
							contributes = true
						}
					}
				}
			} else {
				contributes = true // no spec to check against
			}
			if n.Health == HealthHealthy && contributes {
				ep.Ready++
			}
		}
	}
	if ep.Total > 0 && !hasNumeric {
		for _, name := range namedPorts {
			if !resolved[name] {
				ep.UnresolvedPorts = append(ep.UnresolvedPorts, name)
			}
		}
	}
	b.endpoints[id] = ep
}

func (b *edgeBuilder) ingressEdges(id, ns string, ing *networkingv1.Ingress) {
	if db := ing.Spec.DefaultBackend; db != nil && db.Service != nil {
		b.link(id, EdgeRoutes, "Service", ns, db.Service.Name)
	}
	for _, rule := range ing.Spec.Rules {
		if rule.HTTP == nil {
			continue
		}
		for _, path := range rule.HTTP.Paths {
			if path.Backend.Service != nil {
				b.link(id, EdgeRoutes, "Service", ns, path.Backend.Service.Name)
			}
		}
	}
}

func isGatewayRoute(u *unstructured.Unstructured) bool {
	if u.GroupVersionKind().Group != "gateway.networking.k8s.io" {
		return false
	}
	switch u.GetKind() {
	case "HTTPRoute", "GRPCRoute", "TCPRoute", "TLSRoute", "UDPRoute":
		return true
	}
	return false
}

// A backendRef can name another namespace, which a ReferenceGrant allows.
func (b *edgeBuilder) gatewayRouteEdges(id, ns string, u *unstructured.Unstructured) {
	rules, _, _ := unstructured.NestedSlice(u.Object, "spec", "rules")
	for _, ri := range rules {
		rule, ok := ri.(map[string]any)
		if !ok {
			continue
		}
		refs, _ := rule["backendRefs"].([]any)
		for _, refi := range refs {
			ref, ok := refi.(map[string]any)
			if !ok {
				continue
			}
			name, _ := ref["name"].(string)
			if name == "" {
				continue
			}
			if k, _ := ref["kind"].(string); k != "" && k != "Service" {
				continue
			}
			if group, _ := ref["group"].(string); group != "" {
				continue
			}
			toNS := ns
			if n, _ := ref["namespace"].(string); n != "" {
				toNS = n
			}
			b.link(id, EdgeRoutes, "Service", toNS, name)
		}
	}
}

// traefikIngressRouteEdges skips TraefikService backends, so mirroring and weighting chains are not
// drawn.
func (b *edgeBuilder) traefikIngressRouteEdges(id, ns string, u *unstructured.Unstructured) {
	routes, _, _ := unstructured.NestedSlice(u.Object, "spec", "routes")
	for _, ri := range routes {
		route, ok := ri.(map[string]any)
		if !ok {
			continue
		}
		svcs, _ := route["services"].([]any)
		for _, si := range svcs {
			s, ok := si.(map[string]any)
			if !ok {
				continue
			}
			name, _ := s["name"].(string)
			if name == "" {
				continue
			}
			if k, _ := s["kind"].(string); k != "" && k != "Service" {
				continue
			}
			toNS := ns
			if n, _ := s["namespace"].(string); n != "" {
				toNS = n
			}
			b.link(id, EdgeRoutes, "Service", toNS, name)
		}
	}
}

// An empty PDB selector guards every pod in the namespace, and a nil selector guards none.
func (b *edgeBuilder) pdbEdges(id, ns string, pdb *policyv1.PodDisruptionBudget, nodes []Node) {
	sel, err := metav1.LabelSelectorAsSelector(pdb.Spec.Selector)
	if err != nil {
		return
	}
	for _, n := range nodes {
		if QualifiedKind(n.APIVersion, n.Kind) == "Pod" && n.Namespace == ns && sel.Matches(labels.Set(n.Labels)) {
			b.add(Edge{From: id, To: n.ID, Type: EdgeGuards})
		}
	}
}

func (b *edgeBuilder) networkPolicyEdges(id, ns string, np *networkingv1.NetworkPolicy, nodes []Node) {
	sel, err := metav1.LabelSelectorAsSelector(&np.Spec.PodSelector)
	if err != nil {
		return
	}
	for _, n := range nodes {
		if QualifiedKind(n.APIVersion, n.Kind) == "Pod" && n.Namespace == ns && sel.Matches(labels.Set(n.Labels)) {
			b.add(Edge{From: id, To: n.ID, Type: EdgeGoverns})
		}
	}
}

// A scrape of other namespaces gets no edge, because this snapshot does not have their Services.
func (b *edgeBuilder) scrapeEdges(id, ns string, u *unstructured.Unstructured, nodes []Node) {
	if !scrapeSelectsNamespace(u, ns) {
		return
	}
	// A VMServiceScrape can omit the selector, which then selects every Service, as an empty one does.
	raw, _, _ := unstructured.NestedMap(u.Object, "spec", "selector")
	var ls metav1.LabelSelector
	if runtime.DefaultUnstructuredConverter.FromUnstructured(raw, &ls) != nil {
		return
	}
	sel, err := metav1.LabelSelectorAsSelector(&ls)
	if err != nil {
		return
	}
	for _, n := range nodes {
		if QualifiedKind(n.APIVersion, n.Kind) == "Service" && n.Namespace == ns && sel.Matches(labels.Set(n.Labels)) {
			b.add(Edge{From: id, To: n.ID, Type: EdgeScrapes})
		}
	}
}

// Without a namespaceSelector, a scrape targets its own namespace, which is the snapshot's.
func scrapeSelectsNamespace(u *unstructured.Unstructured, ns string) bool {
	if any, _, _ := unstructured.NestedBool(u.Object, "spec", "namespaceSelector", "any"); any {
		return true
	}
	names, found, _ := unstructured.NestedStringSlice(u.Object, "spec", "namespaceSelector", "matchNames")
	if !found || len(names) == 0 {
		return true
	}
	return slices.Contains(names, ns)
}

func (b *edgeBuilder) subjectEdges(id, bindingNS string, subjects []rbacv1.Subject) {
	for _, s := range subjects {
		if s.Kind == "ServiceAccount" {
			ns := s.Namespace
			if ns == "" {
				ns = bindingNS
			}
			b.link(id, EdgeBinds, "ServiceAccount", ns, s.Name)
		}
		// Users and Groups are not Kubernetes objects, so they have no node.
	}
}

func roleRefNamespace(ref rbacv1.RoleRef, bindingNS string) string {
	if ref.Kind == "ClusterRole" {
		return ""
	}
	return bindingNS
}

func labelsMatch(selector, labels map[string]string) bool {
	for k, v := range selector {
		if labels[k] != v {
			return false
		}
	}
	return true
}
