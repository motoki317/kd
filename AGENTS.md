# Agent guide

kd is a read-only Kubernetes dashboard. A Go server caches the cluster and streams one graph. A Solid client draws the graph.

## Read before you change

| Change | Read |
| --- | --- |
| Anything visible | [docs/design.md](docs/design.md), [docs/client-gotchas.md](docs/client-gotchas.md) |
| Canvas, layout, camera, or usage gauges | [docs/frontend-internals.md](docs/frontend-internals.md) |
| A design decision | The matching record in [docs/ADR/](docs/ADR/README.md) |
| Something you must see running | [docs/live-debug.md](docs/live-debug.md) |
| Work for later | [docs/backlog.md](docs/backlog.md) |

## No machine-local or environment leakage

This rule is absolute. Tracked files and commit messages must reveal nothing about the author's machine or clusters.

- **Never write a real name:** no namespace, cluster, context, node, service, Pod, product, ARN, account ID, internal hostname, or local path. This includes test fixtures and their expected values, "verified live" notes, and doc examples.
- **Use fictional names:** `team-a`, `api-b`, `shop`, `prod-cluster`, and the AWS documentation values `111122223333` and `us-west-2`.
- **Run `go test ./internal/leakcheck/` before you commit.** It takes the real names from your kubeconfig. Put other names in `.leakcheck`, which Git ignores (copy `.leakcheck.example`). With no source, the test skips and proves nothing.

## Repo map

The data flows from top to bottom.

| Part | Place |
| --- | --- |
| Start and flags | `cmd/kd/main.go`, `internal/config` |
| Contexts and cache | `internal/kube/kubeconfig`, `internal/kube/registry`, `internal/kube/store` |
| Graph and health | `internal/kube/graph` |
| Identity and policy | `internal/auth`, `internal/rbac` |
| REST and event streams | `internal/api`, served by `internal/server` with the embedded client |
| Client | `web/src/App.tsx` connects the state modules. `web/src/components/Topology.tsx` manages the canvas |

## Changes that touch several files

| Task | Files |
| --- | --- |
| Add a grouping | See [Add a grouping](docs/frontend-internals.md#add-a-grouping) |
| Add an edge type | `internal/kube/graph/model.go` and `edges.go`, `web/src/types.ts`, `web/src/relationships.ts` |
| Show a new fact about a kind | `internal/kube/graph/spec_<domain>.go`. See `spec.go` for instructions |
| Add a health rule for a custom resource | `internal/kube/graph/health_cr.go`, `health_cr_<family>.go`, `health_cr_test.go` |
| Add an SSE event | `internal/api/sse.go`, `web/src/api.ts` |
| Add a kind icon | With an Argo CD glyph: add it to `web/scripts/import-k8s-icons.mjs` and run the script. Without one: draw it in `web/src/icons.tsx`. Built-in kinds only. Update `icons.test.ts`. Keep the attribution in `NOTICE` |
| Add a short kind label | `web/src/names.ts`: `KIND_SHORT_LABELS` (built-in fallback), and `KIND_ALIASES` (search) if the label is not part of the kind name |
| Change the policy format | `internal/rbac/`, `charts/kd/values.yaml`, `charts/kd/README.md` |

## Build and test

```bash
just build       # client, then ./kd with the client embedded
just test        # Go and client tests
just check       # gofmt, go vet, golangci-lint (advisory), client types
just dev         # Go API on :9123 and Vite on :5173
```

- In `web/`, use `npm test`, not `npx vitest`, which can run a cached Vitest without jsdom.
- In `web/`, use `npm run typecheck`, not `tsc --noEmit`, which ignores the project references.
- A plain `go build` serves a placeholder page instead of the client.
- Write the test first for logic without UI. Prefer YAML fixtures for graph tests.
- For a visible change, measure the result in the running app ([how](docs/live-debug.md)), also at phone width.

## Conventions

- Use Conventional Commits in English with one change per commit. `feat`, `fix`, and `perf` subjects become release notes.
- In comments, write why, not what. Put design decisions in an ADR.
- The client uses Solid 2, not React. Most Solid examples on the web are for Solid 1. See `docs/client-gotchas.md`.
- Use the `release` skill to release. App tags use `vX.Y.Z`. Chart tags use `chart-vX.Y.Z`.
- Use the `improvement-cycle` skill for self-directed improvement.
- Keep session notes in `docs/plans/` (ignored by Git). Put persistent information in a tracked file.

## Traps

- Events are read live and are not cached. Do not read events from `SnapshotNamespace`. Do not load events eagerly in the test fixture (`internal/api/api_test.go`).
- The client must accept malformed stream data, such as `null` for a list (`web/src/graphState.ts`).

## Docs

- The README holds the only quick start: what kd is, one command, then links.
- Put a task in a guide and a setting in `docs/reference/`. Link to a topic instead of copying it.
- Use block YAML, and keep an explicit empty collection when omitting it changes the meaning.
