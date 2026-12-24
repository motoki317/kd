# Deploy kd with Helm

Install kd in a cluster to share one read-only dashboard with your team. kd has no login of its own. A proxy in front of kd signs users in and sends their username in the `X-Forwarded-User` header. To use kd alone, [run it on your machine](https://github.com/motoki317/kd#try-it-on-your-cluster) instead.

## Install

```sh
helm install kd oci://ghcr.io/motoki317/charts/kd --namespace kd --create-namespace
```

kd is now running, but users outside the cluster cannot reach it. To verify the install, forward the port of the Service and send the `X-Forwarded-User` header:

```sh
kubectl --namespace kd port-forward svc/kd 8080:80
curl -H 'X-Forwarded-User: alice' http://localhost:8080/api/v1/contexts
```

kd answers with JSON that contains `"status":"ready"`. Without the `X-Forwarded-User` header, kd answers `unauthorized`. A browser does not send the header, so the dashboard does not open until your proxy is in front of it.

## Open it to your team

```mermaid
sequenceDiagram
    Browser->>Proxy: Request
    Proxy->>Proxy: Sign the user in
    Proxy->>kd: Request with X-Forwarded-User: alice
    kd->>kd: Check trustedProxies and policy
    kd-->>Browser: What alice can see
```

Your proxy must remove any `X-Forwarded-User` header from the client and then set its own. Otherwise, a user can pretend to be someone else.

kd sends live data over WebSocket. Your proxy must allow WebSocket connections and keep the browser's `Host` header. Traefik does both by default, but nginx needs [extra settings](https://nginx.org/en/docs/http/websocket.html).

With Traefik, create a `values.yaml` that sets `config.trustedProxies` and names your forward-auth middleware:

```yaml
config:
  trustedProxies: 10.42.0.0/16 # Addresses of the Traefik Pods. kd rejects requests from others.
ingressRoute:
  enabled: true
  host: kd.example.com
  middlewares:
    - name: auth-admin
      namespace: auth
```

By default, Traefik serves this route over plain HTTP on its `web` entry point. If Traefik terminates TLS, add these fields to `ingressRoute` in `values.yaml`:

```yaml
ingressRoute:
  entryPoints:
    - websecure
  tls: {}
```

With another ingress controller, keep `config.trustedProxies` and use `ingress` in place of `ingressRoute`. Set `enabled`, `className`, `hosts`, and your controller's sign-in `annotations`.

Apply `values.yaml`:

```sh
helm upgrade kd oci://ghcr.io/motoki317/charts/kd --namespace kd --values values.yaml
```

## Choose who can see what

By default, every signed-in user can read everything that kd can read. To restrict access, add a `policy` block to the same `values.yaml`. This example limits every user to the `team-a-*` namespaces, except `alice`, who has the built-in `admin` role:

```yaml
policy:
  defaultRoles:
    - team-a
  roles:
    team-a:
      allow:
        - namespaces:
            - team-a-*
  users:
    alice:
      - admin
```

Run `helm upgrade` again to apply the change. To assign roles by group or deny logs, see the [access policy reference](https://github.com/motoki317/kd/blob/main/docs/reference/policy.md).

## Limit what kd can read

By default, the chart gives kd read access to every kind, including Secrets, so that new custom resources appear without a change. kd never shows Secret values. To limit cluster access, replace `rbac.rules` in `values.yaml` with the kinds that you want. Kinds that you leave out do not appear in kd, so keep `namespaces`:

```yaml
rbac:
  rules:
    - apiGroups:
        - ""
        - apps
        - metrics.k8s.io # CPU and memory usage
      resources:
        - namespaces
        - nodes
        - pods
        - services
        - events
        - deployments
        - replicasets
        - statefulsets
        - daemonsets
      verbs:
        - get
        - list
        - watch
    - apiGroups:
        - ""
      resources:
        - pods/log
      verbs:
        - get
```

## Change other settings

[`values.yaml`](https://github.com/motoki317/kd/blob/main/charts/kd/values.yaml) describes every chart value. The keys under `config` set the [kd flags](https://github.com/motoki317/kd/blob/main/docs/reference/launch.md). For example, `--groups-header` is `config.groupsHeader`. Put any flag without a key under `config.extraArgs`.
