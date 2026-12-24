package graph

import (
	"fmt"
	"sort"
	"strings"

	networkingv1 "k8s.io/api/networking/v1"
	"k8s.io/apimachinery/pkg/apis/meta/v1/unstructured"
	"k8s.io/apimachinery/pkg/runtime"
)

func ingressRoutes(obj runtime.Object) []string {
	ing, ok := obj.(*networkingv1.Ingress)
	if !ok {
		return nil
	}
	var routes []string
	if db := ing.Spec.DefaultBackend; db != nil && db.Service != nil {
		routes = append(routes, "default → "+ingressBackend(db.Service))
	}
	for _, r := range ing.Spec.Rules {
		if r.HTTP == nil {
			continue
		}
		host := r.Host
		if host == "" {
			host = "*"
		}
		for _, p := range r.HTTP.Paths {
			if p.Backend.Service == nil {
				continue // a resource backend, not a Service
			}
			path := p.Path
			if path == "" {
				path = "/"
			}
			routes = append(routes, host+path+" → "+ingressBackend(p.Backend.Service))
		}
	}
	return routes
}

func ingressBackend(s *networkingv1.IngressServiceBackend) string {
	switch {
	case s.Port.Name != "":
		return s.Name + ":" + s.Port.Name
	case s.Port.Number != 0:
		return fmt.Sprintf("%s:%d", s.Name, s.Port.Number)
	default:
		return s.Name
	}
}

func routes(obj runtime.Object) []string {
	if r := ingressRoutes(obj); r != nil {
		return r
	}
	if r := httpRouteRoutes(obj); r != nil {
		return r
	}
	return traefikIngressRouteRoutes(obj)
}

// An HTTPRoute's hostnames apply to every rule. "~" marks a regular expression path.
func httpRouteRoutes(obj runtime.Object) []string {
	u := asUnstructuredKind(obj, "HTTPRoute")
	if u == nil {
		return nil
	}
	hosts, _, _ := unstructured.NestedStringSlice(u.Object, "spec", "hostnames")
	if len(hosts) == 0 {
		hosts = []string{"*"}
	}
	rules, _, _ := unstructured.NestedSlice(u.Object, "spec", "rules")
	var out []string
	for _, ri := range rules {
		rule, ok := ri.(map[string]any)
		if !ok {
			continue
		}
		backend := httpRouteBackends(rule)
		if backend == "" {
			continue
		}
		for _, host := range hosts {
			for _, path := range httpRoutePaths(rule) {
				out = append(out, host+path+" → "+backend)
			}
		}
	}
	return out
}

// No matches, or a match without a path, means every path.
func httpRoutePaths(rule map[string]any) []string {
	matches, _ := rule["matches"].([]any)
	if len(matches) == 0 {
		return []string{"/"}
	}
	var paths []string
	for _, mi := range matches {
		m, ok := mi.(map[string]any)
		if !ok {
			continue
		}
		p, ok := m["path"].(map[string]any)
		if !ok {
			paths = append(paths, "/")
			continue
		}
		value, _ := p["value"].(string)
		if value == "" {
			value = "/"
		}
		if t, _ := p["type"].(string); t == "RegularExpression" {
			value = "~" + value
		}
		paths = append(paths, value)
	}
	if len(paths) == 0 {
		return []string{"/"}
	}
	return paths
}

func httpRouteBackends(rule map[string]any) string {
	refs, _ := rule["backendRefs"].([]any)
	var out []string
	for _, ri := range refs {
		r, ok := ri.(map[string]any)
		if !ok {
			continue
		}
		name, _ := r["name"].(string)
		if name == "" {
			continue
		}
		if port := intStrString(r["port"]); port != "" {
			name += ":" + port
		}
		out = append(out, name)
	}
	return strings.Join(out, ", ")
}

// A route without services, such as a redirect, still shows its match.
func traefikIngressRouteRoutes(obj runtime.Object) []string {
	u := asUnstructuredKind(obj, "IngressRoute")
	if u == nil || !isTraefik(u) {
		return nil
	}
	routeList, _, _ := unstructured.NestedSlice(u.Object, "spec", "routes")
	var out []string
	for _, ri := range routeList {
		route, ok := ri.(map[string]any)
		if !ok {
			continue
		}
		match, _ := route["match"].(string)
		if match == "" {
			continue
		}
		mw := traefikRouteMiddlewares(route)
		if svc := traefikRouteServices(route); svc != "" {
			out = append(out, match+" → "+svc+mw)
		} else {
			out = append(out, match+mw)
		}
	}
	return out
}

// traefikRouteMiddlewares keeps the spec order, because Traefik applies them in sequence. The
// graph has no edge from a route to its middlewares.
func traefikRouteMiddlewares(route map[string]any) string {
	mws, _ := route["middlewares"].([]any)
	var names []string
	for _, mi := range mws {
		m, ok := mi.(map[string]any)
		if !ok {
			continue
		}
		name, _ := m["name"].(string)
		if name == "" {
			continue
		}
		if ns, _ := m["namespace"].(string); ns != "" {
			name = ns + "/" + name
		}
		names = append(names, name)
	}
	if len(names) == 0 {
		return ""
	}
	return " · via " + strings.Join(names, ", ")
}

func traefikRouteServices(route map[string]any) string {
	svcs, _ := route["services"].([]any)
	var out []string
	for _, si := range svcs {
		s, ok := si.(map[string]any)
		if !ok {
			continue
		}
		name, _ := s["name"].(string)
		if name == "" {
			continue
		}
		if ns, _ := s["namespace"].(string); ns != "" {
			name = ns + "/" + name
		}
		if port := intStrString(s["port"]); port != "" {
			name += ":" + port
		}
		out = append(out, name)
	}
	return strings.Join(out, ", ")
}

// A Middleware's spec has one key, which is its type.
func traefikMiddlewareSummary(obj runtime.Object) string {
	u := asUnstructuredKind(obj, "Middleware")
	if u == nil || !isTraefik(u) {
		return ""
	}
	spec, found, _ := unstructured.NestedMap(u.Object, "spec")
	if !found || len(spec) == 0 {
		return ""
	}
	keys := make([]string, 0, len(spec))
	for k := range spec {
		keys = append(keys, k)
	}
	sort.Strings(keys)
	typ := keys[0]
	str := func(path ...string) string {
		s, _, _ := unstructured.NestedString(u.Object, append([]string{"spec", typ}, path...)...)
		return s
	}
	num := func(path ...string) int64 {
		v, _ := nestedNum(u.Object, append([]string{"spec", typ}, path...)...)
		return v
	}
	switch typ {
	case "rateLimit":
		period := str("period")
		if period == "" {
			period = "1s"
		}
		s := fmt.Sprintf("rateLimit %d/%s", num("average"), period)
		if b := num("burst"); b > 0 {
			s += fmt.Sprintf(", burst %d", b)
		}
		return s
	case "redirectScheme":
		if sc := str("scheme"); sc != "" {
			return "redirect → " + sc
		}
		return "redirectScheme"
	case "forwardAuth":
		if a := str("address"); a != "" {
			return "forwardAuth → " + a
		}
		return "forwardAuth"
	case "stripPrefix":
		if p, _, _ := unstructured.NestedStringSlice(u.Object, "spec", typ, "prefixes"); len(p) > 0 {
			return "stripPrefix " + strings.Join(p, ", ")
		}
		return "stripPrefix"
	case "addPrefix":
		if p := str("prefix"); p != "" {
			return "addPrefix " + p
		}
		return "addPrefix"
	case "inFlightReq":
		return fmt.Sprintf("inFlightReq %d", num("amount"))
	case "retry":
		return fmt.Sprintf("retry %d", num("attempts"))
	case "ipAllowList", "ipWhiteList":
		if r, _, _ := unstructured.NestedStringSlice(u.Object, "spec", typ, "sourceRange"); len(r) > 0 {
			return typ + " " + strings.Join(r, ", ")
		}
		return typ
	case "chain":
		if ms, _, _ := unstructured.NestedSlice(u.Object, "spec", typ, "middlewares"); len(ms) > 0 {
			return fmt.Sprintf("chain of %d", len(ms))
		}
		return "chain"
	default:
		return typ
	}
}

func isTraefik(u *unstructured.Unstructured) bool {
	switch u.GroupVersionKind().Group {
	case "traefik.io", "traefik.containo.us":
		return true
	}
	return false
}
