# Access policy

The policy decides what each signed-in user can see in kd. Without a policy, every signed-in user can read everything that kd can read.

```yaml
defaultRoles: # What everyone gets
  - cluster-viewer
roles:
  cluster-viewer:
    allow:
      - clusterScoped: true # Nodes, PersistentVolumes, and other resources without a namespace
  team-a:
    allow:
      - namespaces:
          - team-a-*
users:
  alice:
    - admin
groups:
  team-a-developers:
    - team-a
deny: # Applies to everyone, including admins
  - namespaces:
      - secure
    resources:
      - logs
```

In the Helm chart, put this YAML under `policy` in your values. For the binary, save it as a file and pass it with [`--policy`](launch.md#what-the-user-can-see).

If the policy is invalid at startup, kd does not start. While kd is running, kd applies a changed policy without a restart. If the changed policy is invalid, kd logs the error and keeps the last valid policy.

> **Warning:** A user who can read Nodes also sees the total CPU and memory use of each node, including Pods that the policy hides. Do not rely on a policy alone to isolate tenants.

## How kd decides

A user receives the roles in `defaultRoles`, the roles assigned to the user in `users`, and the roles assigned to the user's groups in `groups`. kd allows a request when at least one of those roles allows it and no rule denies it. Any `deny` rule (in a role or at the top level) overrides every `allow` rule.

## Top-level keys

kd rejects unknown keys and references to undefined roles.

| Key | Meaning | If omitted |
| --- | --- | --- |
| `defaultRoles` | Roles assigned to every signed-in user | `viewer`. To grant access only through `users` or `groups`, set `defaultRoles: []`. |
| `roles` | Custom roles, each with `allow` and `deny` rules and an optional `description` | Only the built-in `viewer` and `admin` roles exist. Both can read everything, and you cannot redefine them. |
| `users` | Maps each username (exactly as the proxy sends it) to a list of roles | No user has extra roles. |
| `groups` | Maps each group (exactly as the proxy sends it) to a list of roles. Requires [`--groups-header`](launch.md#who-the-user-is). | No group has roles. |
| `deny` | Rules that deny access for every user, including `admin` | Nothing is denied. |

## Rule fields

A rule matches when all its fields match. Omit a field to match everything. Passing an empty list (`[]`) fails validation. List fields accept `*` patterns.

| Field | Values |
| --- | --- |
| `namespaces` | Namespace names. Even `"*"` does not match resources without a namespace. |
| `clusterScoped` | `true` matches only resources without a namespace. `false` matches only resources in a namespace. You cannot combine `clusterScoped: true` with `namespaces`. |
| `resources` | `namespaces`, `nodes`, `pods`, `logs`, `events`, `rbac` (roles, bindings, and service accounts), `workloads` (every other kind, including Services, Secrets, and custom resources), or a non-core API group such as `argoproj.io`. |
| `actions` | `get`, `list`, or `watch`. Rules rarely need this field. |
