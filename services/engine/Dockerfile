# syntax=docker/dockerfile:1
# Build context: repository root —  docker build -f services/engine/Dockerfile .
# Produces one image containing the four engine binaries on PATH:
#   migrate, orchestrator, worker, fixtures   (each long-running binary supports `healthcheck`)
FROM golang:1.27.5-alpine AS build
WORKDIR /src/services/engine
ENV CGO_ENABLED=0 GOFLAGS=-trimpath GOTOOLCHAIN=local
COPY services/engine/go.mod services/engine/go.sum ./
RUN --mount=type=cache,target=/go/pkg/mod go mod download
COPY services/engine/ ./
ARG VERSION=dev
RUN --mount=type=cache,target=/go/pkg/mod --mount=type=cache,target=/root/.cache/go-build \
    for b in migrate orchestrator worker fixtures; do \
      go build -ldflags="-s -w -X main.version=${VERSION}" -o /out/$b ./cmd/$b || exit 1; \
    done

FROM gcr.io/distroless/static-debian12:nonroot
COPY --from=build /out/ /usr/local/bin/
COPY database/migrations /migrations
ENV MIGRATIONS_DIR=/migrations
USER nonroot:nonroot
# No default command: compose/Kubernetes choose the binary (e.g. ["orchestrator"]).
ENTRYPOINT []
