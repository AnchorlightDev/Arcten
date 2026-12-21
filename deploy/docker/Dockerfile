# Arcten control plane images. Build from the repository root:
#   docker build -f deploy/docker/Dockerfile --target api    -t arcten/api .
#   docker build -f deploy/docker/Dockerfile --target worker -t arcten/worker .
#   docker build -f deploy/docker/Dockerfile --target web    -t arcten/web .
#   docker build -f deploy/docker/Dockerfile --target cli    -t arcten/cli .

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
COPY packages/core/package.json packages/core/
COPY packages/api-client/package.json packages/api-client/
COPY packages/contracts/package.json packages/contracts/
COPY packages/observability/package.json packages/observability/
COPY tests/e2e/package.json tests/e2e/
RUN --mount=type=cache,target=/root/.local/share/pnpm/store \
    PLAYWRIGHT_SKIP_BROWSER_DOWNLOAD=1 pnpm install --frozen-lockfile --filter "./apps/**" --filter "./packages/**"

FROM deps AS build
COPY . .
ARG ARCTEN_API_ORIGIN=http://api:8080
ARG NEXT_PUBLIC_ARCTEN_SENTRY_DSN=
# Shown in the panel footer. The commit is passed in because .git isn't part of the build context.
ARG NEXT_PUBLIC_ARCTEN_VERSION=0.1.0
ARG NEXT_PUBLIC_ARCTEN_COMMIT=
ENV ARCTEN_API_ORIGIN=$ARCTEN_API_ORIGIN NEXT_PUBLIC_ARCTEN_SENTRY_DSN=$NEXT_PUBLIC_ARCTEN_SENTRY_DSN NEXT_TELEMETRY_DISABLED=1 \
    NEXT_PUBLIC_ARCTEN_VERSION=$NEXT_PUBLIC_ARCTEN_VERSION NEXT_PUBLIC_ARCTEN_COMMIT=$NEXT_PUBLIC_ARCTEN_COMMIT
RUN pnpm --filter @arcten/core build && pnpm --filter @arcten/api build && pnpm --filter @arcten/worker build && pnpm --filter @arcten/agent build && pnpm --filter @arcten/web build && pnpm --filter @arcten/cli build
RUN pnpm --filter @arcten/api deploy --prod --legacy /out/api && pnpm --filter @arcten/worker deploy --prod --legacy /out/worker
# Automatic agent releases: stamp the version from deploy/docker/agent-version.sh into the bundle, so
# the agent the panel serves and the signed release it rolls out report the same version. Kept last so
# a new version doesn't invalidate the cached build steps above.
ARG ARCTEN_AGENT_VERSION=
RUN if [ -n "$ARCTEN_AGENT_VERSION" ]; then node -e ' \
      const fs = require("fs"); const f = "apps/agent/dist/arcten-agent.mjs"; const v = process.env.ARCTEN_AGENT_VERSION; \
      if (!/^\d+\.\d+\.\d+(-[0-9A-Za-z.-]+)?$/.test(v)) throw new Error("Invalid ARCTEN_AGENT_VERSION " + v); \
      const src = fs.readFileSync(f, "utf8"); const re = /AGENT_VERSION = "[^"]+"/g; \
      if ((src.match(re) || []).length !== 1) { console.warn("Agent bundle has no single AGENT_VERSION; not stamping " + v); process.exit(0); } \
      fs.writeFileSync(f, src.replace(re, "AGENT_VERSION = \"" + v + "\"")); console.log("Stamped agent version " + v);'; fi

FROM node:22-alpine AS api
ARG ARCTEN_COMMIT=
LABEL org.opencontainers.image.revision="$ARCTEN_COMMIT"
RUN apk add --no-cache tini && addgroup -S arcten && adduser -S -G arcten arcten
WORKDIR /app
COPY --from=build --chown=arcten:arcten /out/api ./
COPY --from=build --chown=arcten:arcten /repo/apps/api/dist ./dist
COPY --from=build --chown=arcten:arcten /repo/database/migrations ./migrations
COPY --from=build --chown=arcten:arcten /repo/packages/contracts/agent.proto ./contracts/agent.proto
COPY --from=build --chown=arcten:arcten /repo/apps/agent/dist ./agent-dist
COPY --from=build --chown=arcten:arcten /repo/deploy/linux/install-agent.sh ./agent-dist/install-agent.sh
COPY --from=build --chown=arcten:arcten /repo/deploy/linux/arcten-agent-launcher.sh ./agent-dist/arcten-agent-launcher.sh
COPY --from=build --chown=arcten:arcten /repo/deploy/linux/arcten-volume-quota-helper.mjs ./agent-dist/arcten-volume-quota-helper.mjs
ENV NODE_ENV=production ARCTEN_MIGRATIONS_DIR=/app/migrations ARCTEN_API_PORT=8080 \
    ARCTEN_PROTO_PATH=/app/contracts/agent.proto ARCTEN_AGENT_DIST_DIR=/app/agent-dist \
    ARCTEN_AGENT_INSTALLER=/app/agent-dist/install-agent.sh
USER arcten
EXPOSE 8080 8443
HEALTHCHECK --interval=15s --timeout=3s --retries=5 CMD wget -qO- http://127.0.0.1:8080/api/v1/health || exit 1
ENTRYPOINT ["/sbin/tini", "--"]
CMD ["node", "dist/main.js"]

FROM node:22-alpine AS worker
RUN apk add --no-cache tini && addgroup -S arcten && adduser -S -G arcten arcten
RUN mkdir -p /var/lib/arcten/ingress && chown -R arcten:arcten /var/lib/arcten
WORKDIR /app
COPY --from=build --chown=arcten:arcten /out/worker ./
COPY --from=build --chown=arcten:arcten /repo/apps/worker/dist ./dist
ENV NODE_ENV=production
USER arcten
ENTRYPOINT ["/sbin/tini", "--"]
CMD ["node", "dist/main.js"]

FROM node:22-alpine AS web
RUN apk add --no-cache tini && addgroup -S arcten && adduser -S -G arcten arcten
WORKDIR /app
COPY --from=build --chown=arcten:arcten /repo/apps/web/.next/standalone ./
COPY --from=build --chown=arcten:arcten /repo/apps/web/.next/static ./apps/web/.next/static
COPY --from=build --chown=arcten:arcten /repo/apps/web/public ./apps/web/public
ENV NODE_ENV=production PORT=3000 HOSTNAME=0.0.0.0 NEXT_TELEMETRY_DISABLED=1
USER arcten
EXPOSE 3000
ENTRYPOINT ["/sbin/tini", "--"]
CMD ["node", "apps/web/server.js"]

FROM node:22-alpine AS cli
RUN addgroup -S arcten && adduser -S -G arcten arcten
WORKDIR /app
COPY --from=build --chown=arcten:arcten /repo/apps/cli/dist ./dist
COPY --from=build --chown=arcten:arcten /repo/apps/cli/package.json ./
ENV NODE_ENV=production
USER arcten
ENTRYPOINT ["node", "dist/main.js"]
