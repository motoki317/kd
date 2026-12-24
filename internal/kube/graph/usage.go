package graph

import (
	"context"
	"sort"

	metav1 "k8s.io/apimachinery/pkg/apis/meta/v1"
	metricsv1beta1 "k8s.io/metrics/pkg/apis/metrics/v1beta1"
	metricsversioned "k8s.io/metrics/pkg/client/clientset/versioned"
)

type ResourceUsage struct {
	CPUMilli int64 `json:"cpuMilli,omitempty"`
	MemBytes int64 `json:"memBytes,omitempty"`
	// Only for pods with several containers, to keep the payload for the whole cluster small.
	Containers []ContainerUsage `json:"containers,omitempty"`
}

type ContainerUsage struct {
	Name     string `json:"name"`
	CPUMilli int64  `json:"cpuMilli,omitempty"`
	MemBytes int64  `json:"memBytes,omitempty"`
}

// Usage is the SSE `usage` payload, keyed by the UID of a Pod or Node.
type Usage struct {
	Items map[string]ResourceUsage `json:"items"`
}

// UIDResolver exists because metrics-server reports names without UIDs. Nodes pass "" as namespace.
type UIDResolver func(namespace, name string) (uid string, ok bool)

// BuildUsage skips metrics of objects that the resolvers do not know.
func BuildUsage(ctx context.Context, mc metricsversioned.Interface, resolvePod, resolveNode UIDResolver) (*Usage, error) {
	podList, err := mc.MetricsV1beta1().PodMetricses(metav1.NamespaceAll).List(ctx, metav1.ListOptions{})
	if err != nil {
		return nil, err
	}
	nodeList, err := mc.MetricsV1beta1().NodeMetricses().List(ctx, metav1.ListOptions{})
	if err != nil {
		return nil, err
	}

	return &Usage{Items: joinUsage(podList.Items, nodeList.Items, resolvePod, resolveNode)}, nil
}

// joinUsage is separate because the fake metrics client's List returns no items to test with.
func joinUsage(pods []metricsv1beta1.PodMetrics, nodes []metricsv1beta1.NodeMetrics, resolvePod, resolveNode UIDResolver) map[string]ResourceUsage {
	items := map[string]ResourceUsage{}
	for i := range pods {
		pm := &pods[i]
		uid, ok := resolvePod(pm.Namespace, pm.Name)
		if !ok {
			continue
		}
		var cpu, mem int64
		var breakdown []ContainerUsage
		for j := range pm.Containers {
			c := &pm.Containers[j]
			cc, cm := c.Usage.Cpu().MilliValue(), c.Usage.Memory().Value()
			cpu += cc
			mem += cm
			breakdown = append(breakdown, ContainerUsage{Name: c.Name, CPUMilli: cc, MemBytes: cm})
		}
		u := ResourceUsage{CPUMilli: cpu, MemBytes: mem}
		if len(breakdown) > 1 {
			// metrics-server guarantees no order, and equal ticks must marshal identically.
			sort.Slice(breakdown, func(a, b int) bool { return breakdown[a].Name < breakdown[b].Name })
			u.Containers = breakdown
		}
		items[uid] = u
	}
	for i := range nodes {
		nm := &nodes[i]
		uid, ok := resolveNode("", nm.Name)
		if !ok {
			continue
		}
		items[uid] = ResourceUsage{
			CPUMilli: nm.Usage.Cpu().MilliValue(),
			MemBytes: nm.Usage.Memory().Value(),
		}
	}
	return items
}
