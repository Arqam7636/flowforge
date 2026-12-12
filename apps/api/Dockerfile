# syntax=docker/dockerfile:1
# FlowForge API image. Build context: repository root.
#   docker build -f apps/api/Dockerfile -t flowforge-api .
ARG NODE_IMAGE=node:24.24.0-alpine3.24

FROM ${NODE_IMAGE} AS build
ENV PNPM_HOME=/pnpm CI=true
RUN corepack enable
WORKDIR /repo
# Dependency layer: only the lockfile, so source edits do not invalidate the package cache.
COPY pnpm-lock.yaml pnpm-workspace.yaml package.json ./
RUN --mount=type=cache,id=pnpm-store,target=/pnpm/store pnpm fetch
COPY . .
RUN --mount=type=cache,id=pnpm-store,target=/pnpm/store \
    pnpm install --offline --frozen-lockfile --filter "@flowforge/api..."
RUN pnpm --filter @flowforge/workflow-schema build \
 && pnpm --filter @flowforge/contracts build \
 && pnpm --filter @flowforge/api build
# Self-contained production bundle: compiled API, built workspace packages, prod deps only.
RUN --mount=type=cache,id=pnpm-store,target=/pnpm/store \
    pnpm --filter @flowforge/api deploy --prod --legacy /out

FROM ${NODE_IMAGE} AS runtime
ENV NODE_ENV=production \
    FLOWFORGE_EXAMPLES_DIR=/app/examples/workflows
WORKDIR /app
COPY --from=build --chown=root:root /out ./
COPY --chown=root:root examples/workflows ./examples/workflows
# The application files are owned by root and read-only for the runtime user.
USER node
EXPOSE 3000 9464
STOPSIGNAL SIGTERM
CMD ["node", "--enable-source-maps", "--import", "./dist/instrumentation.js", "dist/main.js"]
