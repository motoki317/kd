// Package rbac decides access from policy.yaml: some allow rule must match, and no deny rule may match.
// See docs/ADR/20260612-policy-yaml-authorization.md.
package rbac

import (
	"context"
	"crypto/sha256"
	"strings"
	"sync"

	"github.com/motoki317/kd/internal/kube"
)

const (
	RoleViewer = "viewer"
	RoleAdmin  = "admin"
)

// An empty pattern list matches everything. A nil clusterScoped leaves the scope to namespaces.
type rule struct {
	namespaces    []string
	clusterScoped *bool
	resources     []string
	actions       []string
}

// A rule matches on any of the resource classes, so that a deny on one class of a kind blocks the kind.
func (r rule) matches(scope string, resources []string, action string) bool {
	return r.matchesScope(scope) &&
		matchAny(r.actions, action) &&
		matchAnyValue(r.resources, resources)
}

// Namespace patterns never match the cluster scope. A rule without any scope matches everything, so that
// a bare deny cannot be bypassed through cluster-scoped resources.
func (r rule) matchesScope(scope string) bool {
	if scope == kube.ClusterScope {
		if r.clusterScoped != nil {
			return *r.clusterScoped
		}
		return len(r.namespaces) == 0
	}
	if r.clusterScoped != nil && *r.clusterScoped {
		return false
	}
	return matchAny(r.namespaces, scope)
}

func matchAny(patterns []string, value string) bool {
	if len(patterns) == 0 {
		return true
	}
	for _, p := range patterns {
		if globMatch(p, value) {
			return true
		}
	}
	return false
}

func matchAnyValue(patterns []string, values []string) bool {
	if len(patterns) == 0 {
		return true
	}
	for _, v := range values {
		for _, p := range patterns {
			if globMatch(p, v) {
				return true
			}
		}
	}
	return false
}

type role struct {
	allow []rule
	deny  []rule
}

func builtinRoles() map[string]role {
	return map[string]role{
		RoleViewer: {allow: []rule{{actions: []string{"get", "list", "watch"}}}},
		RoleAdmin:  {allow: []rule{{}}},
	}
}

// Policy is immutable.
type Policy struct {
	defaultRoles []string
	roles        map[string]role
	users        map[string][]string
	groups       map[string][]string
	deny         []rule
	sum          [sha256.Size]byte // of the source document
}

type Enforcer struct {
	mu       sync.RWMutex
	policy   *Policy
	lifetime context.Context
	cancel   context.CancelFunc
}

func NewEnforcer(p *Policy) *Enforcer {
	ctx, cancel := context.WithCancel(context.Background())
	return &Enforcer{policy: p, lifetime: ctx, cancel: cancel}
}

// Lifetime ends when grants change, so open streams reconnect and authorize again.
func (e *Enforcer) Lifetime() context.Context { e.mu.RLock(); defer e.mu.RUnlock(); return e.lifetime }

func (e *Enforcer) Replace(p *Policy) {
	e.mu.Lock()
	defer e.mu.Unlock()
	e.cancel()
	e.lifetime, e.cancel = context.WithCancel(context.Background())
	e.policy = p
}

func (e *Enforcer) current() *Policy {
	e.mu.RLock()
	defer e.mu.RUnlock()
	return e.policy
}

// Enforce takes kube.ClusterScope as the namespace of cluster-scoped resources.
func (e *Enforcer) Enforce(user string, groups []string, namespace, resource, action string) bool {
	return e.EnforceAny(user, groups, namespace, []string{resource}, action)
}

// EnforceAny passes if a rule allows any of the resource classes and no rule denies any of them.
func (e *Enforcer) EnforceAny(user string, groups []string, namespace string, resources []string, action string) bool {
	return e.current().decide(user, groups, namespace, resources, action)
}

// VisibleNamespaces filters namespaces to those the caller may list pods in, preserving order.
func (e *Enforcer) VisibleNamespaces(user string, groups []string, namespaces []string) []string {
	var visible []string
	for _, ns := range namespaces {
		if e.Enforce(user, groups, ns, "pods", "list") {
			visible = append(visible, ns)
		}
	}
	return visible
}

func (p *Policy) decide(user string, groups []string, scope string, resources []string, action string) bool {
	for _, r := range p.deny {
		if r.matches(scope, resources, action) {
			return false
		}
	}
	names := p.roleSet(user, groups)
	// Check every role's denies first, so that no other role's allow can override one.
	for name := range names {
		for _, r := range p.roles[name].deny {
			if r.matches(scope, resources, action) {
				return false
			}
		}
	}
	for name := range names {
		for _, r := range p.roles[name].allow {
			if r.matches(scope, resources, action) {
				return true
			}
		}
	}
	return false
}

func (p *Policy) roleSet(user string, groups []string) map[string]struct{} {
	set := map[string]struct{}{}
	add := func(names []string) {
		for _, n := range names {
			set[n] = struct{}{}
		}
	}
	add(p.defaultRoles)
	add(p.users[user])
	for _, g := range groups {
		add(p.groups[g])
	}
	return set
}

func globMatch(pattern, value string) bool {
	if pattern == "*" || pattern == value {
		return true
	}
	if !strings.Contains(pattern, "*") {
		return false
	}
	segments := strings.Split(pattern, "*")
	rest := value
	for i, seg := range segments {
		if seg == "" {
			continue
		}
		switch i {
		case 0:
			if !strings.HasPrefix(rest, seg) {
				return false
			}
			rest = rest[len(seg):]
		case len(segments) - 1:
			if !strings.HasSuffix(rest, seg) {
				return false
			}
		default:
			idx := strings.Index(rest, seg)
			if idx < 0 {
				return false
			}
			rest = rest[idx+len(seg):]
		}
	}
	return true
}
