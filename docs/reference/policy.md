# Authorization policy

kd decides what a signed-in user can see. Kubernetes RBAC decides what kd itself can read. An allow in `policy.yaml` cannot grant access the server's Kubernetes identity lacks.

kd combines the caller's default, user, and group roles. A request needs a matching allow. Any matching deny wins, including a deny from a different role. kd rejects an invalid policy at startup. On reload it logs the error and keeps the last valid policy.

**Deployment limit:** The Nodes capacity view uses cluster-wide data. Do not rely on a namespace policy to isolate tenants who share a kd instance.

## defaultRoles

List of roles assigned to every authenticated user. Defaults to `viewer` when omitted. Set `defaultRoles: []` explicitly for access by assignment only. Omitting the key does **not** lock down access.

## roles

Map of role names to definitions. The built-in `viewer` role allows reads and `admin` allows all actions. Neither can be redefined. Each custom role can have a `description` and lists of `allow` and `deny` rules. A description has no effect on access. Defining a role does not assign it.

## users and groups

Maps from the exact username or group name sent by the proxy to a list of role names. Both maps default to no assignments. Unknown role names are errors. Group assignments require a configured groups header.

## deny

List of rules that apply to everyone, including admins. Defaults to no global denies.

## Rule fields

A rule matches when all its fields match. The list fields accept `*` globs. An omitted list matches everything the other fields permit. An explicitly empty pattern list is invalid.

- `namespaces` — list of namespace names or patterns. Even `"*"` here only covers namespaced resources.
- `clusterScoped` — boolean. `true` matches only cluster-scoped resources and cannot be combined with `namespaces`. `false` matches only namespaced resources. Omit both scope fields to match either scope.
- `resources` — list of kd resource classes (`namespaces`, `workloads`, `pods`, `logs`, `events`, `rbac`, `nodes`) or Kubernetes API groups such as `argoproj.io`.
- `actions` — list of actions. kd uses `get`, `list`, and `watch`.

For an example with user and group assignments, see [Configure authorization](../../charts/kd/README.md#authorization-policyyaml).
