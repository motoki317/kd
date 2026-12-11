# Explore the dashboard

## Trace a workload

Select a namespace and group by Relationship. Follow ownership links from a Deployment to its ReplicaSets and Pods. Turn on network, volume, RBAC, disruption, or monitoring links to see which resources a workload depends on. Select a resource to open its details.

![Relationship view with several link types enabled](images/kd_multi_relation.png)

## Compare capacity and usage

Group by Nodes to compare nodes and the Pods scheduled on them. Bars share a scale for each resource: twice the memory takes twice the space. Live CPU and memory usage needs metrics-server.

![Node and Pod capacity bars](images/kd_nodes.png)

## Find a resource by kind

Group by Kind to see resources of the same kind together, including custom resources in the namespace.

![Namespace resources grouped by kind](images/kd_kinds.png)
