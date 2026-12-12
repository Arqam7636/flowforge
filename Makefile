# FlowForge developer commands. Every target runs real tools; see docs/testing/README.md.
SHELL := /bin/bash
.SHELLFLAGS := -eu -o pipefail -c
.DEFAULT_GOAL := help

ENGINE_DIR := services/engine
COMPOSE ?= docker compose
GOLANGCI_IMAGE := golangci/golangci-lint:v2.16.0
GO_TEST_FLAGS ?= -count=1

.PHONY: help
help: ## List targets
	@grep -E '^[a-zA-Z0-9_-]+:.*?## ' $(MAKEFILE_LIST) | awk 'BEGIN {FS = ":.*?## "}; {printf "  \033[36m%-22s\033[0m %s\n", $$1, $$2}'

# ---- Setup -----------------------------------------------------------------------------
.PHONY: bootstrap
bootstrap: ## Install JS + Go dependencies and build shared packages
	@node -e 'const v=process.versions.node.split(".")[0]; if (v!=="24") { console.error("Node 24 required (see .nvmrc), found " + process.version); process.exit(1) }'
	corepack enable
	pnpm install --frozen-lockfile
	pnpm --filter "./packages/*" build
	cd $(ENGINE_DIR) && go mod download

# ---- Docker Compose --------------------------------------------------------------------
.PHONY: up up-observability down logs ps migrate seed dev reset-dev-data
up: ## Build and start the full stack (http://localhost:8080)
	$(COMPOSE) up -d --build --wait

up-observability: ## Start the stack plus OTel Collector, Prometheus (:9095) and Grafana (:3001)
	OTEL_EXPORTER_OTLP_ENDPOINT=http://otel-collector:4318 $(COMPOSE) --profile observability up -d --build --wait

down: ## Stop the stack (keeps data volumes)
	$(COMPOSE) --profile observability down

logs: ## Follow logs of all services
	$(COMPOSE) logs -f --tail=100

ps: ## Show service status
	$(COMPOSE) ps

migrate: ## Apply database migrations (one-shot migrate container)
	$(COMPOSE) run --rm migrate migrate up

seed: ## Load demo accounts and example workflows (development/demo only)
	$(COMPOSE) run --rm api node dist/cli/seed.js

dev: ## Infrastructure in Docker, API + web with hot reload on the host
	$(COMPOSE) up -d --wait postgres redis mailpit fixtures migrate orchestrator worker
	pnpm --filter "./packages/*" build
	DATABASE_URL=postgres://flowforge:flowforge-dev-password@localhost:5432/flowforge?sslmode=disable \
	REDIS_URL=redis://localhost:6379/0 SMTP_URL=smtp://localhost:1025 \
	PUBLIC_BASE_URL=http://localhost:5173 \
	FLOWFORGE_ENCRYPTION_KEYS=dev1:Zmxvd2ZvcmdlLWRldi1rZXktZG8tbm90LXVzZSEhISE= FLOWFORGE_ACTIVE_ENCRYPTION_KEY_ID=dev1 \
	SESSION_SECRET=flowforge-development-session-secret-not-for-production \
	pnpm --parallel --filter @flowforge/api --filter @flowforge/web dev

reset-dev-data: ## DESTRUCTIVE: delete local Postgres/Redis/Grafana volumes
	@read -p "This deletes all local FlowForge data volumes. Type 'reset' to continue: " ans && [ "$$ans" = reset ]
	$(COMPOSE) --profile observability down -v

# ---- Quality ---------------------------------------------------------------------------
.PHONY: format format-check lint typecheck test test-go test-race vet go-lint contracts-check docs-check verify
format: ## Format TS/JSON/MD and Go code
	pnpm format
	cd $(ENGINE_DIR) && gofmt -w .

format-check: ## Check formatting without writing
	pnpm format:check
	@cd $(ENGINE_DIR) && test -z "$$(gofmt -l .)" || (echo "gofmt needed:"; gofmt -l .; exit 1)

lint: ## ESLint (TS) + golangci-lint (Go, via pinned Docker image)
	pnpm lint
	$(MAKE) go-lint

go-lint:
	docker run --rm -v "$(CURDIR)/$(ENGINE_DIR)":/src -w /src -v flowforge-golangci-cache:/root/.cache $(GOLANGCI_IMAGE) golangci-lint run ./...

typecheck: ## TypeScript type checking for all packages
	pnpm --filter "./packages/*" build
	pnpm -r typecheck

test: ## Unit tests (TypeScript + Go, no Docker required)
	pnpm test
	$(MAKE) test-go

test-go:
	cd $(ENGINE_DIR) && go test $(GO_TEST_FLAGS) ./...

test-race: ## Go unit tests with the race detector
	cd $(ENGINE_DIR) && go test $(GO_TEST_FLAGS) -race ./...

vet:
	cd $(ENGINE_DIR) && go vet ./...

contracts-check: ## Regenerate OpenAPI, client, validators and fixtures; fail on drift
	node scripts/check-contract-drift.mjs

docs-check: ## Relative links and backticked repo paths in Markdown must exist
	python3 scripts/check-doc-links.py

verify: format-check lint typecheck test vet test-race contracts-check docs-check ## Core checks (non-zero exit on any failure)
	@echo "verify: all core checks passed"

# ---- Slower suites ---------------------------------------------------------------------
.PHONY: test-integration test-e2e test-resilience benchmark security-scan build verify-release coverage backup-restore-drill
test-integration: ## Go + API integration tests against real Postgres/Redis (Testcontainers)
	cd $(ENGINE_DIR) && go test $(GO_TEST_FLAGS) -tags integration -timeout 20m ./...
	pnpm --filter @flowforge/api test:integration

test-e2e: ## Playwright journeys against the compose stack (starts it if needed)
	$(COMPOSE) up -d --build --wait
	$(MAKE) seed
	pnpm --filter @flowforge/e2e test

test-resilience: ## Fault-injection scenarios against the compose stack
	$(COMPOSE) up -d --build --wait
	bash tests/resilience/run.sh

benchmark: ## Go benchmarks + k6 load scenarios (see docs/testing/performance.md)
	cd $(ENGINE_DIR) && go test -run '^$$' -bench . -benchmem ./...
	bash tests/load/run.sh

backup-restore-drill: ## DESTRUCTIVE to local dev data: back up, delete marker data, restore, verify
	node scripts/backup-restore-drill.mjs

coverage: ## Measure coverage (Go + TS) into ./coverage
	bash scripts/coverage.sh

security-scan: ## Dependency audits, govulncheck, secret scan, Trivy image scan
	bash scripts/security-scan.sh

build: ## Build all packages, apps and container images
	pnpm build
	cd $(ENGINE_DIR) && go build ./...
	$(COMPOSE) build

verify-release: verify test-integration build ## Release gate: core + integration + images
	bash scripts/validate-production-config.sh
	@echo "verify-release: passed"
