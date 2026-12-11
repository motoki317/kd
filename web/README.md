# Develop the dashboard

From the repository root, enter `nix develop` for the project's toolchain, or install Go (see [go.mod](../go.mod)), Node (see [CI](../.github/workflows/ci.yaml)), npm, and just. Install the client dependencies:

```sh
(cd web && npm ci)
```

With a working kubeconfig, start the API and Vite together:

```sh
KD_ADDR=127.0.0.1:9123 just dev
```

Open <http://localhost:5173/>. Vite proxies `/api` to the Go server. Work on the client with the [design guide](../docs/design.md) and [client gotchas](../docs/client-gotchas.md).

## Check a change

```sh
just test
(cd web && npm run typecheck)
just build
./kd --version
```

`just build` writes the client to `internal/server/webdist` and embeds it in `./kd`. A plain Go build serves a placeholder instead. For visual checks, use the [disposable cluster guide](../docs/live-debug.md).
