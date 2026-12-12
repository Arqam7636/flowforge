# syntax=docker/dockerfile:1.7
# Builds the SPA and serves it with Caddy (which also reverse-proxies /api). Build context: repo root.
FROM node:24.24.0-alpine3.24 AS build
ENV PNPM_HOME=/pnpm PATH=/pnpm:$PATH CI=true
RUN corepack enable
WORKDIR /repo
COPY package.json pnpm-lock.yaml pnpm-workspace.yaml tsconfig.base.json ./
COPY packages/workflow-schema/package.json packages/workflow-schema/
COPY packages/contracts/package.json packages/contracts/
COPY packages/api-client/package.json packages/api-client/
COPY apps/web/package.json apps/web/
RUN --mount=type=cache,id=pnpm,target=/pnpm/store pnpm install --frozen-lockfile --filter "@flowforge/web..."
COPY packages ./packages
COPY apps/web ./apps/web
RUN pnpm --filter "@flowforge/web^..." build && pnpm --filter @flowforge/web build

FROM caddy:2.11.9-alpine
COPY infrastructure/reverse-proxy/Caddyfile /etc/caddy/Caddyfile
COPY --from=build /repo/apps/web/dist /srv/web
EXPOSE 8080 443
