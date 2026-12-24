# Architecture Decision Records

An ADR records why kd is built as it is, and which alternatives were rejected. Read the matching ADR before you propose a different design.

## Add or replace an ADR

1. Copy `_template.md` to `YYYYMMDD-<short-title>.md`. Use the date from the `date` field.
2. Fill in every section. Set `status` to `proposed` while the pull request is open. Set `status` to `accepted` after merge.
3. Add a line to the index below.

To replace an accepted ADR, set its `status` to `superseded`. Add `_` before its filename. Link both ADRs to each other.

## Index

**Server and data**

- [Architecture overview](20260527-architecture-overview.md): one Go binary with an embedded client and an informer cache.
- [Kubernetes access model](20260527-kubernetes-access-model.md): one read-only ServiceAccount, with authorization in kd.
- [Dynamic informers and cluster scope](20260528-dynamic-informers-and-cluster-scope.md): one informer for each discovered resource, CRDs included.
- [Kubeconfig context switcher](20260528-kubeconfig-context-switcher.md): one cache for each context, hidden in a cluster.
- [Event streams over WebSocket](20261224-event-streams-over-websocket.md): one WebSocket for each live feed.
- [Real-time transport over SSE](_20260527-realtime-transport-sse.md): superseded by WebSocket.

**Identity and permissions**

- [Proxy authentication](20260527-proxy-authentication.md): kd trusts an identity header and has no login.
- [Authorization with policy.yaml](20260612-policy-yaml-authorization.md): roles, users, groups, and deny rules.
- [Authorization with policy.csv](_20260527-declarative-rbac-policy-csv.md): superseded by policy.yaml.

**Graph and health**

- [Resource relationship graph](20260527-resource-relationship-graph.md): owner references plus inferred edges, built on the server.
- [Workload counts never read Degraded](20260611-workload-counts-never-degraded.md): Degraded needs evidence of a failure, not a count of zero.

**Client**

- [Frontend stack](20260527-frontend-stack.md): Solid, Vite, Dagre, and SVG.
- [Relationship filter and grouping](20260603-unified-view-relationship-filter-grouping.md): two independent client controls instead of fixed views.
- [Nodes capacity view](20260603-nodes-capacity-usage-visualization.md): bar length shows capacity and usage.
- [Drawer usage gauges](20260610-drawer-usage-gauges-attribution.md): the total against its limits, split by Pod or container.
- [Testing view math](20260605-testing-view-math-vs-headless-animation.md): unit tests cover the camera target, because headless browsers freeze animation.

**Release**

- [Release pipeline](20260612-release-pipeline.md): the app and the chart have separate versions and tags.
