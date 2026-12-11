# kd Helm chart

Deploy kd when several people need a read-only dashboard. kd has no login. Before publishing a route, restrict access to the authentication proxy. Have it strip incoming username and group headers and set them from the authenticated identity.

```bash
helm install kd oci://ghcr.io/motoki317/charts/kd --namespace kd --create-namespace
```

This installs a ClusterIP Service without an external route. From a checkout, use `./charts/kd` in place of the OCI chart.

## What it creates

| Resource | Purpose |
| --- | --- |
| `ServiceAccount` + `ClusterRole` + `ClusterRoleBinding` | The one identity kd runs as — wildcard read (`*` `*` `get/list/watch`) so the dynamic-informer factory can discover every API resource the cluster exposes, including CRDs installed at runtime; plus `pods/log`. kd does its own authorization on top. Set `rbac.create=false` to omit the role and binding. `serviceAccount.create` controls the ServiceAccount separately. |
| `ConfigMap` (`*-policy`) | The declarative `policy.yaml`. Hot-reloaded — edit the policy and re-apply, no restart. Disable with `policy.enabled=false`. |
| `Deployment` + `Service` | The kd server (container `:9123` → Service `:80`), read-only root FS, non-root. |
| `Ingress` *(optional)* | A standard Kubernetes Ingress (`ingress.enabled=true`). |
| `IngressRoute` *(optional)* | A Traefik route behind a forward-auth middleware (`ingressRoute.enabled=true`). |

## Configuration

All values are documented inline in [`values.yaml`](values.yaml) and validated against
[`values.schema.json`](values.schema.json) (regenerate with `just chart-schema`, or
`cd charts/kd && helm schema`).

### Image

The chart deploys the official image `ghcr.io/motoki317/kd` at the chart's `appVersion` — a
release tag. Set `image.tag` to pin a different kd version, or `image.repository`
to use an image from your own registry. The root [Dockerfile](https://github.com/motoki317/kd/blob/main/Dockerfile) builds the image from source.

### Authorization (policy.yaml)

The chart mounts the `policy` values below as `policy.yaml` (except the chart switch `enabled`). Set `config.groupsHeader` only if your proxy supplies trusted groups; otherwise leave it unset. In this example every authenticated user starts as a viewer. The team role denies logs in team namespaces, and the global rule denies logs in `secure` to everyone.

```yaml
policy:
  enabled: true
  # Everyone may read everything; set [] to lock down to explicit assignments.
  defaultRoles:
    - viewer
  roles:
    team-a:
      description: Read everything in team-a's namespaces, except pod logs.
      allow:
        - namespaces:
            - team-a-*
      deny:
        - namespaces:
            - team-a-*
          resources:
            - logs
    cluster-viewer:
      description: Read cluster-scoped resources (Nodes, PVs, CRDs, ...), nothing namespaced.
      allow:
        - clusterScoped: true
  users:
    alice:
      - admin
  groups:
    platform-team:
      - admin
    team-a-developers:
      - team-a
      - cluster-viewer
  # Nobody — not even admins — reads pod logs in the secure namespace.
  deny:
    - namespaces:
        - secure
      resources:
        - logs
```

Apply changes through your chart values. kd reloads the mounted policy without a restart. See the [policy reference](https://github.com/motoki317/kd/blob/main/docs/reference/policy.md) for rule fields, defaults, precedence, and validation.

### Identity header

kd trusts `X-Forwarded-User` by default (`config.userHeader`). If kd could be reached without going
through the proxy, set `config.trustedProxies` to the proxy's CIDR so a client cannot spoof the
header. Set `config.groupsHeader` to enable group-based policy.

### Auth edge

- **Standard Ingress** (`ingress.enabled=true`): bring your own auth — most operators front kd with
  an auth annotation/middleware on the Ingress.
- **Traefik IngressRoute** (`ingressRoute.enabled=true`): set `ingressRoute.host` and
  `ingressRoute.middlewares` to a forward-auth middleware that emits the identity header, e.g.:

  ```yaml
  ingressRoute:
    enabled: true
    host: kd.example.com
    middlewares:
      - name: auth-admin
        namespace: auth
  ```

  The route binds the plaintext `web` entrypoint and serves no TLS by default — most edges
  terminate TLS upstream. To terminate TLS at Traefik instead, keep the auth middleware above and add these overrides to the same values:

  ```yaml
  ingressRoute:
    entryPoints:
      - websecure
    tls: {} # Traefik's default certificate/TLS store; or set e.g. certResolver here.
  ```

## Narrowing the ClusterRole

The default grants wildcard read so dynamic informers can discover CRDs at runtime — the same model
ArgoCD ships with. For a least-privilege footprint, replace `rbac.rules` with an explicit allowlist;
the trade-off is that new CRDs aren't visible until you add them. A kind kd cannot list and watch will be missing from the dashboard.

```yaml
rbac:
  rules:
    - apiGroups:
        - ""
      resources:
        - namespaces
        - nodes
        - pods
        - services
        - configmaps
        - secrets
        - persistentvolumeclaims
        - serviceaccounts
        - events
      verbs:
        - "get"
        - "list"
        - "watch"
    # Without this, every usage gauge goes dark: the capacity view's Use bars and the drawer's
    # CPU/memory gauges read live consumption from metrics-server under the same identity.
    - apiGroups:
        - "metrics.k8s.io"
      resources:
        - "pods"
        - "nodes"
      verbs:
        - "get"
        - "list"
    - apiGroups:
        - ""
      resources:
        - "pods/log"
      verbs:
        - "get"
    - apiGroups:
        - "apps"
      resources:
        - "deployments"
        - "replicasets"
        - "statefulsets"
        - "daemonsets"
      verbs:
        - "get"
        - "list"
        - "watch"
    - apiGroups:
        - "batch"
      resources:
        - "jobs"
        - "cronjobs"
      verbs:
        - "get"
        - "list"
        - "watch"
    - apiGroups:
        - "networking.k8s.io"
      resources:
        - "ingresses"
      verbs:
        - "get"
        - "list"
        - "watch"
    - apiGroups:
        - "rbac.authorization.k8s.io"
      resources:
        - "roles"
        - "rolebindings"
        - "clusterroles"
        - "clusterrolebindings"
      verbs:
        - "get"
        - "list"
        - "watch"
```

## Tuning eager-load

kd starts watches for discovered kinds except those in [DefaultSkipKinds](https://github.com/motoki317/kd/blob/main/internal/kube/store/store.go). Use the resource name (plural) when overriding this set.

- `config.skipKinds: "workflows,leases"` — extra resource names to skip, on top of the defaults.
- `config.eagerKinds: "leases"` — resource names to force-include, overriding both the defaults and
  `skipKinds`. (Not useful for `events`: the Events tab always queries the API live — short-lived,
  high-cardinality events are deliberately never cached.)
