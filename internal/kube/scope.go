package kube

// ClusterScope cannot collide with a Kubernetes namespace: DNS labels disallow underscores.
const ClusterScope = "__cluster__"
