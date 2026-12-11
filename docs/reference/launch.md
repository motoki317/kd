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

## Listen address

`--addr` (environment: `KD_ADDR`) defaults to `:9123`, which is not restricted to loopback. Use a loopback address for a local session. Run `./kd --help` to list server flags without starting kd.

## Kubeconfig

`--kubeconfig` takes a file path and defaults to `KUBECONFIG`. With neither set, kd tries in-cluster credentials, then the default kubeconfig. Outside the cluster, the switcher lists contexts from the kubeconfig kd read at startup. Restart kd after changing that file.

## Proxy identity

- `--user-header` (`KD_USER_HEADER`, default `X-Forwarded-User`) names the header set by the authentication proxy.
- `--groups-header` (`KD_GROUPS_HEADER`, unset by default) names the optional groups header. `--groups-delimiter` (`KD_GROUPS_DELIMITER`, default comma) separates group names.
- `--trusted-proxies` (`KD_TRUSTED_PROXIES`) accepts a comma-separated list of proxy CIDRs. The default empty list does not restrict the source address. Restrict this list and the network path for a shared dashboard.

## Authorization

- `--policy` (`KD_POLICY`) takes a [policy file](policy.md). Without a file, every authenticated user is a viewer.
- `--policy-reload-interval` (`KD_POLICY_RELOAD_INTERVAL`, default `10s`) sets how often kd checks the file for changes.

## Watches

- `--resync` (`KD_RESYNC`, default `10m`) sets the informer resync period.
- `--skip-kinds` (`KD_SKIP_KINDS`) adds resource names to the built-in exclusions. `--eager-kinds` (`KD_EAGER_KINDS`) overrides both the built-in exclusions and `--skip-kinds`. Both take comma-separated lists and default to no overrides. See [Tuning eager-load](../../charts/kd/README.md#tuning-eager-load).

## Diagnostics

- `--log-level` (`KD_LOG_LEVEL`, default `info`) accepts `debug`, `info`, `warn`, or `error`.
- `--log-format` (`KD_LOG_FORMAT`, default `auto`) accepts `auto`, `console`, `text`, or `json`. In auto mode kd chooses console output for a terminal and text otherwise.
- `--pprof-addr` (`KD_PPROF_ADDR`, unset by default) enables a separate profiling listener. Keep it private.
- `--version` prints the build identity and exits without loading a kubeconfig.
