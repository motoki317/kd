// Package discovery lists the API resources of a cluster that an informer can watch.
package discovery

import (
	"cmp"
	"context"
	"fmt"
	"log/slog"
	"slices"
	"strings"

	metav1 "k8s.io/apimachinery/pkg/apis/meta/v1"
	"k8s.io/apimachinery/pkg/runtime/schema"
	"k8s.io/client-go/discovery"
)

type Resource struct {
	GVR        schema.GroupVersionResource
	Kind       string
	Namespaced bool
	ShortNames []string
}

type Discoverer interface {
	// Discover returns the resources in a stable order.
	Discover(ctx context.Context) ([]Resource, error)
}

func FromClient(d discovery.ServerResourcesInterfaceWithContext) Discoverer {
	return clientDiscoverer{d: d}
}

type clientDiscoverer struct {
	d discovery.ServerResourcesInterfaceWithContext
}

// Discover uses preferred versions so informers do not watch two versions of the same kind.
func (c clientDiscoverer) Discover(ctx context.Context) ([]Resource, error) {
	lists, err := c.d.ServerPreferredResourcesWithContext(ctx)
	// Client-go can report cancellation during a group lookup as a partial discovery failure.
	if ctx.Err() != nil {
		return nil, ctx.Err()
	}
	// A broken aggregated API is common and must not hide the kinds that did answer.
	if discovery.IsGroupDiscoveryFailedError(err) {
		slog.Warn("discovery: kinds of some API groups are missing", "err", err)
	} else if err != nil {
		return nil, fmt.Errorf("discovery: server preferred resources: %w", err)
	}
	var out []Resource
	for _, list := range lists {
		if list == nil {
			continue
		}
		gv, parseErr := schema.ParseGroupVersion(list.GroupVersion)
		if parseErr != nil {
			continue
		}
		for _, r := range list.APIResources {
			if !canListWatch(r) || isSubresource(r) {
				continue
			}
			// Most resources leave Group and Version empty and inherit them from the list.
			g, v := r.Group, r.Version
			if g == "" {
				g = gv.Group
			}
			if v == "" {
				v = gv.Version
			}
			out = append(out, Resource{
				GVR:        schema.GroupVersionResource{Group: g, Version: v, Resource: r.Name},
				Kind:       r.Kind,
				Namespaced: r.Namespaced,
				ShortNames: r.ShortNames,
			})
		}
	}
	slices.SortFunc(out, func(a, b Resource) int {
		if c := cmp.Compare(a.GVR.Group, b.GVR.Group); c != 0 {
			return c
		}
		if c := cmp.Compare(a.GVR.Version, b.GVR.Version); c != 0 {
			return c
		}
		return cmp.Compare(a.GVR.Resource, b.GVR.Resource)
	})
	return out, nil
}

func canListWatch(r metav1.APIResource) bool {
	return slices.Contains(r.Verbs, "list") && slices.Contains(r.Verbs, "watch")
}

func isSubresource(r metav1.APIResource) bool {
	return strings.Contains(r.Name, "/")
}

func Static(res []Resource) Discoverer { return staticDiscoverer{res: slices.Clone(res)} }

type staticDiscoverer struct{ res []Resource }

func (s staticDiscoverer) Discover(context.Context) ([]Resource, error) { return s.res, nil }
