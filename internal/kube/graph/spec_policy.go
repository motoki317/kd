package graph

import (
	"fmt"
	"strings"

	networkingv1 "k8s.io/api/networking/v1"
	policyv1 "k8s.io/api/policy/v1"
	metav1 "k8s.io/apimachinery/pkg/apis/meta/v1"
	"k8s.io/apimachinery/pkg/apis/meta/v1/unstructured"
	"k8s.io/apimachinery/pkg/runtime"
)

// networkPolicySummary shows the peers of each rule, because an empty rule allows everyone while no
// rules deny everyone. It leaves out a direction that policyTypes does not govern.
func networkPolicySummary(obj runtime.Object) []string {
	np, ok := obj.(*networkingv1.NetworkPolicy)
	if !ok {
		return nil
	}
	governs := func(t networkingv1.PolicyType) bool {
		for _, p := range np.Spec.PolicyTypes {
			if p == t {
				return true
			}
		}
		return false
	}
	out := []string{"targets: " + selectorSummary(&np.Spec.PodSelector)}
	if governs(networkingv1.PolicyTypeIngress) {
		if len(np.Spec.Ingress) == 0 {
			out = append(out, "Ingress: deny all")
		} else {
			for _, r := range np.Spec.Ingress {
				out = append(out, npRule("Ingress", "←", npPorts(r.Ports), npPeers(r.From)))
			}
		}
	}
	if governs(networkingv1.PolicyTypeEgress) {
		if len(np.Spec.Egress) == 0 {
			out = append(out, "Egress: deny all")
		} else {
			for _, r := range np.Spec.Egress {
				out = append(out, npRule("Egress", "→", npPorts(r.Ports), npPeers(r.To)))
			}
		}
	}
	return out
}

// An empty from or to allows every peer, and empty ports allow every port.
func npRule(dir, arrow, ports, peers string) string {
	s := dir
	if ports != "" {
		s += " " + ports
	}
	if peers == "" {
		peers = "anywhere"
	}
	return s + " " + arrow + " " + peers
}

func npPeers(peers []networkingv1.NetworkPolicyPeer) string {
	out := make([]string, 0, len(peers))
	for _, p := range peers {
		if s := npPeer(p); s != "" {
			out = append(out, s)
		}
	}
	return strings.Join(out, ", ")
}

func npPeer(p networkingv1.NetworkPolicyPeer) string {
	if p.IPBlock != nil {
		s := p.IPBlock.CIDR
		if len(p.IPBlock.Except) > 0 {
			s += " except " + strings.Join(p.IPBlock.Except, ", ")
		}
		return s
	}
	if p.NamespaceSelector != nil {
		ns := npNamespace(p.NamespaceSelector)
		if p.PodSelector != nil {
			return ns + "/" + selectorSummary(p.PodSelector)
		}
		return ns + "/all pods"
	}
	if p.PodSelector != nil {
		return selectorSummary(p.PodSelector)
	}
	return ""
}

// Every namespace has the immutable label kubernetes.io/metadata.name, so show that value as the name.
func npNamespace(sel *metav1.LabelSelector) string {
	if sel != nil && len(sel.MatchExpressions) == 0 && len(sel.MatchLabels) == 1 {
		if name, ok := sel.MatchLabels["kubernetes.io/metadata.name"]; ok {
			return name
		}
	}
	if sel == nil || (len(sel.MatchLabels) == 0 && len(sel.MatchExpressions) == 0) {
		return "all ns"
	}
	return selectorSummary(sel)
}

func npPorts(ports []networkingv1.NetworkPolicyPort) string {
	out := make([]string, 0, len(ports))
	for _, p := range ports {
		proto := "TCP"
		if p.Protocol != nil {
			proto = string(*p.Protocol)
		}
		if p.Port == nil {
			out = append(out, proto)
		} else {
			port := p.Port.String()
			if p.EndPort != nil {
				port += fmt.Sprintf("-%d", *p.EndPort)
			}
			out = append(out, port+"/"+proto)
		}
	}
	return strings.Join(out, ", ")
}

// webhookConfigSummary shows "Fail" when any webhook fails closed: while its backend is down, the
// apiserver rejects every matching request.
func webhookConfigSummary(obj runtime.Object) string {
	u := asUnstructuredKind(obj, "ValidatingWebhookConfiguration", "MutatingWebhookConfiguration")
	if u == nil {
		return ""
	}
	webhooks, _, _ := unstructured.NestedSlice(u.Object, "webhooks")
	if len(webhooks) == 0 {
		return ""
	}
	failClosed := false
	for _, wi := range webhooks {
		w, ok := wi.(map[string]any)
		if !ok {
			continue
		}
		if fp, _ := w["failurePolicy"].(string); fp != "Ignore" { // unset defaults to Fail in v1
			failClosed = true
		}
	}
	policy := "Ignore"
	if failClosed {
		policy = "Fail"
	}
	unit := "webhooks"
	if len(webhooks) == 1 {
		unit = "webhook"
	}
	return fmt.Sprintf("%d %s · %s", len(webhooks), unit, policy)
}

func pdbPolicy(obj runtime.Object) string {
	p, ok := obj.(*policyv1.PodDisruptionBudget)
	if !ok {
		return ""
	}
	switch {
	case p.Spec.MinAvailable != nil:
		return "min " + p.Spec.MinAvailable.String()
	case p.Spec.MaxUnavailable != nil:
		return "max " + p.Spec.MaxUnavailable.String()
	}
	return ""
}

func pdbDisruptions(obj runtime.Object) string {
	if p, ok := obj.(*policyv1.PodDisruptionBudget); ok {
		return fmt.Sprintf("%d", p.Status.DisruptionsAllowed)
	}
	return ""
}
