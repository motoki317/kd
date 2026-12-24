package graph

import (
	"net/url"
	"strings"

	"k8s.io/apimachinery/pkg/apis/meta/v1/unstructured"
	"k8s.io/apimachinery/pkg/runtime"
)

func certNames(obj runtime.Object) string {
	u := asUnstructuredKind(obj, "Certificate")
	if u == nil {
		return ""
	}
	var names []string
	seen := map[string]bool{}
	add := func(n string) {
		if n != "" && !seen[n] {
			seen[n] = true
			names = append(names, n)
		}
	}
	if cn, _, _ := unstructured.NestedString(u.Object, "spec", "commonName"); cn != "" {
		add(cn)
	}
	if dns, found, _ := unstructured.NestedStringSlice(u.Object, "spec", "dnsNames"); found {
		for _, n := range dns {
			add(n)
		}
	}
	return strings.Join(names, ", ")
}

func certIssuer(obj runtime.Object) string {
	u := asUnstructuredKind(obj, "Certificate")
	if u == nil {
		return ""
	}
	name, _, _ := unstructured.NestedString(u.Object, "spec", "issuerRef", "name")
	return name
}

func certExpiry(obj runtime.Object) string {
	u := asUnstructuredKind(obj, "Certificate")
	if u == nil {
		return ""
	}
	notAfter, _, _ := unstructured.NestedString(u.Object, "status", "notAfter")
	return notAfter
}

func issuerConfig(obj runtime.Object) string {
	u := asUnstructuredKind(obj, "Issuer", "ClusterIssuer")
	if u == nil {
		return ""
	}
	spec, found, _ := unstructured.NestedMap(u.Object, "spec")
	if !found {
		return ""
	}
	if acme, ok := spec["acme"].(map[string]any); ok {
		server, _ := acme["server"].(string)
		return "ACME · " + acmeServerName(server)
	}
	for key, label := range map[string]string{"ca": "CA", "vault": "Vault", "selfSigned": "SelfSigned", "venafi": "Venafi"} {
		if _, ok := spec[key]; ok {
			return label
		}
	}
	return ""
}

// acmeServerName marks Let's Encrypt staging, because clients do not trust its certificates.
func acmeServerName(server string) string {
	switch {
	case server == "":
		return "unknown server"
	case strings.Contains(server, "acme-staging") && strings.Contains(server, "letsencrypt.org"):
		return "Let's Encrypt (staging — untrusted)"
	case strings.Contains(server, "letsencrypt.org"):
		return "Let's Encrypt"
	default:
		if u, err := url.Parse(server); err == nil && u.Host != "" {
			return u.Host
		}
		return server
	}
}
