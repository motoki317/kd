FROM node:26-alpine AS web
WORKDIR /web
COPY web/package.json web/package-lock.json ./
RUN npm ci
COPY web/ ./
# Emits into the Go server package (see web/vite.config.ts outDir).
RUN npm run build

FROM golang:1.27-alpine AS server
WORKDIR /src
# The image version falls back to dev when the build context lacks usable Git metadata.
RUN apk add --no-cache git
COPY go.mod go.sum ./
RUN go mod download
COPY . .
COPY --from=web /internal/server/webdist ./internal/server/webdist
# safe.directory clears git's dubious-ownership guard on the root-owned copy; --match 'v[0-9]*'
# picks the app tag (vX.Y.Z), never the chart-v* tags sharing the commit.
# -C /: in a Git worktree, /src/.git points outside the build context, and git refuses to run there.
RUN git -C / config --global --add safe.directory /src && \
    VERSION="$(git describe --tags --always --dirty --match 'v[0-9]*' 2>/dev/null || echo dev)" && \
    COMMIT="$(git rev-parse HEAD 2>/dev/null || echo unknown)" && \
    CGO_ENABLED=0 go build -tags embed_web \
      -ldflags="-s -w -X github.com/motoki317/kd/internal/version.version=${VERSION} -X github.com/motoki317/kd/internal/version.commit=${COMMIT}" \
      -o /kd ./cmd/kd

FROM gcr.io/distroless/static-debian12:nonroot
COPY --from=server /kd /kd
EXPOSE 9123
USER nonroot:nonroot
ENTRYPOINT ["/kd"]
