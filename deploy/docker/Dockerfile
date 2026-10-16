# Lodestar control plane images. Build from the repository root:
#   docker build -f deploy/docker/Dockerfile --target api    -t lodestar/api .
#   docker build -f deploy/docker/Dockerfile --target worker -t lodestar/worker .
#   docker build -f deploy/docker/Dockerfile --target web    -t lodestar/web .

FROM node:22-alpine AS base
RUN npm install -g pnpm@10.18.0 && apk add --no-cache tini
WORKDIR /repo

FROM base AS deps
COPY pnpm-lock.yaml pnpm-workspace.yaml package.json tsconfig.base.json ./
COPY apps/api/package.json apps/api/
COPY apps/worker/package.json apps/worker/
COPY apps/web/package.json apps/web/
COPY apps/cli/package.json apps/cli/
COPY apps/agent/package.json apps/agent/
COPY packages/api-client/package.json packages/api-client/
COPY packages/contracts/package.json packages/contracts/
COPY packages/observability/package.json packages/observability/
COPY tests/e2e/package.json tests/e2e/
RUN PLAYWRIGHT_SKIP_BROWSER_DOWNLOAD=1 pnpm install --frozen-lockfile --filter "./apps/**" --filter "./packages/**"

FROM deps AS build
COPY . .
ARG LODESTAR_API_ORIGIN=http://api:8080
ENV LODESTAR_API_ORIGIN=$LODESTAR_API_ORIGIN NEXT_TELEMETRY_DISABLED=1
RUN pnpm --filter @lodestar/api build && pnpm --filter @lodestar/worker build && pnpm --filter @lodestar/agent build && pnpm --filter @lodestar/web build
RUN pnpm --filter @lodestar/api deploy --prod --legacy /out/api && pnpm --filter @lodestar/worker deploy --prod --legacy /out/worker

FROM node:22-alpine AS api
RUN apk add --no-cache tini && addgroup -S lodestar && adduser -S -G lodestar lodestar
WORKDIR /app
COPY --from=build --chown=lodestar:lodestar /out/api ./
COPY --from=build --chown=lodestar:lodestar /repo/apps/api/dist ./dist
COPY --from=build --chown=lodestar:lodestar /repo/database/migrations ./migrations
COPY --from=build --chown=lodestar:lodestar /repo/packages/contracts/agent.proto ./contracts/agent.proto
COPY --from=build --chown=lodestar:lodestar /repo/apps/agent/dist ./agent-dist
COPY --from=build --chown=lodestar:lodestar /repo/deploy/linux/install-agent.sh ./agent-dist/install-agent.sh
COPY --from=build --chown=lodestar:lodestar /repo/deploy/linux/lodestar-agent-launcher.sh ./agent-dist/lodestar-agent-launcher.sh
ENV NODE_ENV=production LODESTAR_MIGRATIONS_DIR=/app/migrations LODESTAR_API_PORT=8080 \
    LODESTAR_PROTO_PATH=/app/contracts/agent.proto LODESTAR_AGENT_DIST_DIR=/app/agent-dist \
    LODESTAR_AGENT_INSTALLER=/app/agent-dist/install-agent.sh
USER lodestar
EXPOSE 8080 8443
HEALTHCHECK --interval=15s --timeout=3s --retries=5 CMD wget -qO- http://127.0.0.1:8080/api/v1/health || exit 1
ENTRYPOINT ["/sbin/tini", "--"]
CMD ["node", "dist/main.js"]

FROM node:22-alpine AS worker
RUN apk add --no-cache tini && addgroup -S lodestar && adduser -S -G lodestar lodestar
RUN mkdir -p /var/lib/lodestar/ingress && chown -R lodestar:lodestar /var/lib/lodestar
WORKDIR /app
COPY --from=build --chown=lodestar:lodestar /out/worker ./
COPY --from=build --chown=lodestar:lodestar /repo/apps/worker/dist ./dist
ENV NODE_ENV=production
USER lodestar
ENTRYPOINT ["/sbin/tini", "--"]
CMD ["node", "dist/main.js"]

FROM node:22-alpine AS web
RUN apk add --no-cache tini && addgroup -S lodestar && adduser -S -G lodestar lodestar
WORKDIR /app
COPY --from=build --chown=lodestar:lodestar /repo/apps/web/.next/standalone ./
COPY --from=build --chown=lodestar:lodestar /repo/apps/web/.next/static ./apps/web/.next/static
COPY --from=build --chown=lodestar:lodestar /repo/apps/web/public ./apps/web/public
ENV NODE_ENV=production PORT=3000 HOSTNAME=0.0.0.0 NEXT_TELEMETRY_DISABLED=1
USER lodestar
EXPOSE 3000
ENTRYPOINT ["/sbin/tini", "--"]
CMD ["node", "apps/web/server.js"]
