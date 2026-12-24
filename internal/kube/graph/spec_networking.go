package graph

import (
	"fmt"
	"strings"

	corev1 "k8s.io/api/core/v1"
	networkingv1 "k8s.io/api/networking/v1"
	"k8s.io/apimachinery/pkg/apis/meta/v1/unstructured"
	"k8s.io/apimachinery/pkg/runtime"
)

func servicePorts(obj runtime.Object) []string {
	svc, ok := obj.(*corev1.Service)
	if !ok {
		return nil
	}
	if len(svc.Spec.Ports) == 0 {
		return nil
	}
	out := make([]string, 0, len(svc.Spec.Ports))
	for _, p := range svc.Spec.Ports {
		s := fmt.Sprintf("%d", p.Port)
		if tp := p.TargetPort.String(); tp != "" && tp != "0" && tp != s {
			s += "→" + tp
		}
		if p.NodePort != 0 {
			s += fmt.Sprintf(":%d", p.NodePort)
		}
		proto := p.Protocol
		if proto == "" {
			proto = corev1.ProtocolTCP
		}
		s += "/" + string(proto)
		if p.Name != "" {
			s = p.Name + " " + s
		}
		out = append(out, s)
	}
	return out
}

func serviceClusterIP(obj runtime.Object) string {
	svc, ok := obj.(*corev1.Service)
	if !ok {
		return ""
	}
	switch {
	case svc.Spec.Type == corev1.ServiceTypeExternalName:
		return svc.Spec.ExternalName
	case svc.Spec.ClusterIP == corev1.ClusterIPNone:
		return "headless"
	default:
		return svc.Spec.ClusterIP
	}
}

func serviceSelector(obj runtime.Object) string {
	svc, ok := obj.(*corev1.Service)
	if !ok {
		return ""
	}
	return labelMapString(svc.Spec.Selector)
}

func externalAddress(obj runtime.Object) string {
	switch o := obj.(type) {
	case *corev1.Service:
		var addrs []string
		for _, ing := range o.Status.LoadBalancer.Ingress {
			addrs = appendLBAddr(addrs, ing.IP, ing.Hostname)
		}
		addrs = append(addrs, o.Spec.ExternalIPs...)
		if len(addrs) == 0 {
			if o.Spec.Type == corev1.ServiceTypeLoadBalancer {
				return "pending" // the provider has not assigned an address yet
			}
			return ""
		}
		return strings.Join(addrs, ", ")
	case *networkingv1.Ingress:
		// No "pending" here: an Ingress without an address may have no controller at all.
		var addrs []string
		for _, ing := range o.Status.LoadBalancer.Ingress {
			addrs = appendLBAddr(addrs, ing.IP, ing.Hostname)
		}
		return strings.Join(addrs, ", ")
	}
	return ""
}

func appendLBAddr(addrs []string, ip, hostname string) []string {
	if ip != "" {
		return append(addrs, ip)
	}
	if hostname != "" {
		return append(addrs, hostname)
	}
	return addrs
}

func ingressClassSummary(obj runtime.Object) string {
	u := asUnstructuredKind(obj, "IngressClass")
	if u == nil {
		return ""
	}
	controller, _, _ := unstructured.NestedString(u.Object, "spec", "controller")
	if controller == "" {
		return ""
	}
	parts := []string{controller}
	if u.GetAnnotations()["ingressclass.kubernetes.io/is-default-class"] == "true" {
		parts = append(parts, "default")
	}
	return strings.Join(parts, " · ")
}
