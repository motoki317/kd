# Launch commands

## Release archive

The [app releases](https://github.com/motoki317/kd/releases) include a binary with the dashboard embedded for Linux and macOS on amd64 and arm64. See [Run kd locally](../quickstart.md).

## Nix

```sh
nix run github:motoki317/kd -- --addr 127.0.0.1:9123
```

Requires Nix with flakes enabled.

## mise

```sh
mise x github:motoki317/kd@latest -- kd --addr 127.0.0.1:9123
```

## `--addr`

With a development identity, kd listens on `127.0.0.1:9123` by default. To allow LAN access, set `--addr=:9123` or `KD_ADDR=:9123`. This binds all interfaces: anyone who can reach the listener can use the development identity. With proxy authentication, the default is `:9123`.

## `--kubeconfig`

Default unset. Select one kubeconfig file. Without it, kd merges the files listed in `KUBECONFIG`, as kubectl does. With neither setting, kd tries in-cluster credentials, then the default kubeconfig. Restart kd after changing a file.

## `--user-header`

`KD_USER_HEADER`, default `X-Forwarded-User`. Read the username from this proxy header.

## `--groups-header`

`KD_GROUPS_HEADER`, default unset. Read group names from this proxy header.

## `--groups-delimiter`

`KD_GROUPS_DELIMITER`, default comma. Split the groups header on this string.

## `--trusted-proxies`

`KD_TRUSTED_PROXIES`, default empty. Only addresses in these comma-separated CIDRs can assert proxy identity. An empty list does not restrict the source address.

## `--dev-user`

`KD_DEV_USER`, default unset. Use a fixed identity instead of proxy authentication. Outside a cluster, the default username header alone does not disable automatic `dev` mode. Set `--trusted-proxies` when running behind a proxy. Keep local use on loopback.

## `--policy`

`KD_POLICY`, default unset. Load an [authorization policy](policy.md) from this file. Without a file, every authenticated user can read everything kd serves.

## `--policy-reload-interval`

`KD_POLICY_RELOAD_INTERVAL`, default `10s`. Check the policy file for changes at this interval.

## `--resync`

`KD_RESYNC`, default `10m`. Set the informer resync period.

## `--skip-kinds`

`KD_SKIP_KINDS`, default empty. Add these comma-separated resource names to the built-in eager-load exclusions. See [Tuning eager-load](../../charts/kd/README.md#tuning-eager-load).

## `--eager-kinds`

`KD_EAGER_KINDS`, default empty. Start watches for these comma-separated resource names even if excluded by default or by `--skip-kinds`.

## `--log-level`

`KD_LOG_LEVEL`, default `info`. Choose `debug`, `info`, `warn` (or `warning`), or `error`.

## `--log-format`

`KD_LOG_FORMAT`, default `auto`. Choose `console` (or `pretty`), `text`, or `json`. In `auto` mode, kd uses console output for a terminal and text otherwise.

## `--pprof-addr`

`KD_PPROF_ADDR`, default unset. Enable Go profiling on a separate listener. Keep it private.

## `--version`

Print the build identity and exit without loading a kubeconfig. Use `--help` to list flags without starting kd.
