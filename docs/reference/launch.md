# Flags

You can set each flag except `--version` as an environment variable instead. If both are set, the flag wins. For the Helm chart, see [Change other settings](../../charts/kd/README.md#change-other-settings).

## Server

| Flag | Variable | Default | Meaning |
| --- | --- | --- | --- |
| `--addr` | `KD_ADDR` | `127.0.0.1:9123` without a login, `:9123` behind a login proxy | Address to listen on. Without a login, `:9123` lets anyone who can reach the port read your cluster. |
| `--kubeconfig` | `KUBECONFIG` | unset | Kubeconfig file to use. `KUBECONFIG` can list several files, as in kubectl. If both are unset, kd uses its Pod's service account, or `~/.kube/config` outside a cluster. Restart kd after you change a file. |
| `--log-level` | `KD_LOG_LEVEL` | `info` | `debug`, `info`, `warn`, or `error` |
| `--log-format` | `KD_LOG_FORMAT` | `auto` | `console`, `text`, or `json`. `auto` uses `console` when stderr is a terminal and `text` otherwise. |
| `--pprof-addr` | `KD_PPROF_ADDR` | unset | Separate address for Go profiling, off when unset. Keep it private. |
| `--version` | | | Print the build version and commit, then exit. |

## Who the user is

In a cluster, kd reads the user from a request header that your login proxy sets. Outside a cluster, kd treats every request as the `dev` user without a login, unless you set `--trusted-proxies`, `--groups-header`, or a `--user-header` other than `X-Forwarded-User`.

| Flag | Variable | Default | Meaning |
| --- | --- | --- | --- |
| `--user-header` | `KD_USER_HEADER` | `X-Forwarded-User` | Request header with the username |
| `--groups-header` | `KD_GROUPS_HEADER` | unset | Request header with the user's groups |
| `--groups-delimiter` | `KD_GROUPS_DELIMITER` | `,` | Separator between groups in `--groups-header` |
| `--trusted-proxies` | `KD_TRUSTED_PROXIES` | unset | Comma-separated CIDRs of your login proxy. kd responds with 401 to other clients. If unset, kd trusts every client. |
| `--dev-user` | `KD_DEV_USER` | unset | Treat every request as this user and skip header and `--trusted-proxies` checks |

## What the user can see

| Flag | Variable | Default | Meaning |
| --- | --- | --- | --- |
| `--policy` | `KD_POLICY` | unset | [Access policy](policy.md) file. Without one, every authenticated user can read everything that kd can read. |
| `--policy-reload-interval` | `KD_POLICY_RELOAD_INTERVAL` | `10s` | How often kd checks the policy file for changes. |

## What kd loads

kd loads every kind that it can list, except a [built-in list](../../internal/kube/store/store.go) of kinds that are large and rarely useful, such as `leases` and `endpointslices`. A kind that kd does not load does not appear in kd, except `events`, which kd queries on demand. For `--skip-kinds` and `--eager-kinds`, use the names in the `NAME` column of `kubectl api-resources`.

| Flag | Variable | Default | Meaning |
| --- | --- | --- | --- |
| `--skip-kinds` | `KD_SKIP_KINDS` | unset | Comma-separated kinds to exclude in addition to the built-in list, such as `workflows,configmaps` |
| `--eager-kinds` | `KD_EAGER_KINDS` | unset | Comma-separated kinds to load even if `--skip-kinds` or the built-in list excludes them |
| `--resync` | `KD_RESYNC` | `10m` | Informer resync period |
