[private]
default:
    @just --list

# Multi-line recipes use [script], not shebangs: just executes a shebang recipe from its temporary directory,
# which WSL2 mounts noexec.
set script-interpreter := ['bash', '-euo', 'pipefail']

# Run the Go API (:9123) and the Vite dev server (:5173) together.
[script]
dev:
    trap 'kill 0' EXIT
    go run ./cmd/kd &
    (cd web && npm run dev) &
    wait

# Run the Go API server only.
dev-server:
    go run ./cmd/kd

# Run the Vite dev server only.
dev-web:
    cd web && npm run dev

# The match pattern excludes chart-v* tags, which can be on the same commit.
# Build the client, embed it, and build the kd binary into ./kd.
[script]
build: build-web
    v="$(git describe --tags --always --dirty --match 'v[0-9]*' 2>/dev/null || echo dev)"
    c="$(git rev-parse HEAD 2>/dev/null || echo unknown)"
    CGO_ENABLED=0 go build -tags embed_web \
      -ldflags="-s -w -X github.com/motoki317/kd/internal/version.version=${v} -X github.com/motoki317/kd/internal/version.commit=${c}" \
      -o kd ./cmd/kd

# Build the client into the embed directory (internal/server/webdist).
build-web:
    cd web && npm run build

# Run all tests (Go + client).
test: test-go test-web

test-go:
    go test ./...

test-web:
    cd web && npm test --if-present

[private]
check-go:
    @u="$(gofmt -l cmd internal)"; if [ -n "$u" ]; then echo "gofmt needed:"; echo "$u"; exit 1; fi
    go vet ./...

# Static checks: gofmt + go vet + golangci-lint + client typecheck.
check: check-go
    golangci-lint run ./... || true
    cd web && npm run typecheck

# Pre-commit gate: build, gofmt, go vet, and tests, without the slow golangci-lint.
pre-commit: build check-go test

# Verify the Nix build. The pre-commit hook runs this only for dependency and flake changes (~60–95 s).
nix-build:
    nix build .#kd --no-link --print-build-logs

# Regenerate the Helm chart's values.schema.json from values.yaml, then lint the chart.
chart-schema:
    cd charts/kd && helm schema && helm lint .

# Format Go and client sources.
fmt:
    go fmt ./...
    cd web && npx prettier --write src

# Install client dependencies.
setup:
    cd web && npm install

# The memory limits lower the reported node capacity, so that the usage bars in the Nodes view are visible.
# Create a k3d demo cluster with healthy workloads (kubeconfig: /tmp/kd-demo.kubeconfig). See docs/live-debug.md.
[script]
demo-up:
    k3d cluster create kd-demo --servers-memory 4GB --agents 1 --agents-memory 2GB --kubeconfig-update-default=false --wait
    k3d kubeconfig get kd-demo > /tmp/kd-demo.kubeconfig
    KUBECONFIG=/tmp/kd-demo.kubeconfig kubectl wait --for=create crd/middlewares.traefik.io --timeout=3m
    KUBECONFIG=/tmp/kd-demo.kubeconfig kubectl apply -f docs/demo/seed.yaml
    echo "run: KUBECONFIG=/tmp/kd-demo.kubeconfig ./kd -dev-user dev -addr :8099"

# Tear the demo cluster down.
demo-down:
    k3d cluster delete kd-demo
