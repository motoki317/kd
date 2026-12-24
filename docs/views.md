# Views

Choose a namespace in the sidebar, or choose `[cluster]` for resources with no namespace. Then choose a view above the canvas. Click any resource to open its details.

## Relationship: trace a workload

Follow the arrows from a Deployment to its ReplicaSets and Pods. Under **Filters**, turn on network, volume, RBAC, disruption, or monitoring links to see what else the workload depends on.

![Relationship view with several link types enabled](images/kd_multi_relation.png)

## Nodes: compare capacity and usage

Each node has two bars: **Use** shows what its Pods use now, and **Req** shows what they request. Switch between CPU and memory at the top. All bars share one scale, so a bar for twice the memory is twice as long.

To show **Use**, the cluster must run [metrics-server](https://github.com/kubernetes-sigs/metrics-server).

![Node and Pod capacity bars](images/kd_nodes.png)

## Kind: find a resource

See all resources in the namespace grouped by kind, including custom resources.

![Namespace resources grouped by kind](images/kd_kinds.png)
