# Arcten control plane images. Build from the repository root:
#   docker build -f deploy/docker/Dockerfile --target api    -t arcten/api .
#   docker build -f deploy/docker/Dockerfile --target worker -t arcten/worker .
#   docker build -f deploy/docker/Dockerfile --target web    -t arcten/web .
#   docker build -f deploy/docker/Dockerfile --target cli    -t arcten/cli .
#   docker build -f deploy/docker/Dockerfile --target provider-runner -t arcten/provider-runner .
#   docker build -f deploy/docker/Dockerfile --target mcp    -t arcten/mcp .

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
COPY apps/provider-runner/package.json apps/provider-runner/
COPY apps/mcp/package.json apps/mcp/
COPY packages/core/package.json packages/core/
COPY packages/api-client/package.json packages/api-client/
COPY packages/contracts/package.json packages/contracts/
COPY packages/observability/package.json packages/observability/
COPY tests/e2e/package.json tests/e2e/
RUN --mount=type=cache,target=/root/.local/share/pnpm/store \
    PLAYWRIGHT_SKIP_BROWSER_DOWNLOAD=1 pnpm install --frozen-lockfile --filter "./apps/**" --filter "./packages/**"

# One build stage per app, each copying only the files that app is built from. BuildKit reuses a stage
# when none of those files changed, so a commit rebuilds just the apps it touches. When an app starts
# using another workspace package, copy that package into its stage (a missing one fails the build).
# Don't pass the commit in as a build arg: it changes every time and would rebuild everything.
FROM deps AS core-build
COPY packages/core packages/core
RUN pnpm --filter @arcten/core build

FROM core-build AS api-build
COPY packages/observability packages/observability
COPY apps/api/tsconfig.json apps/api/
COPY apps/api/src apps/api/src
RUN pnpm --filter @arcten/api build && pnpm --filter @arcten/api deploy --prod --legacy /out/api

FROM core-build AS worker-build
COPY packages/observability packages/observability
COPY apps/worker/tsconfig.json apps/worker/
COPY apps/worker/src apps/worker/src
RUN pnpm --filter @arcten/worker build && pnpm --filter @arcten/worker deploy --prod --legacy /out/worker

FROM core-build AS web-build
COPY packages/api-client packages/api-client
COPY apps/web apps/web
ARG ARCTEN_API_ORIGIN=http://api:8080
# The panel passes /mcp on to the MCP server, so Claude can connect at the panel's own address.
ARG ARCTEN_MCP_ORIGIN=http://mcp:8090
ARG NEXT_PUBLIC_ARCTEN_SENTRY_DSN=
# Shown in the panel footer. The commit beside it is read at runtime from ARCTEN_COMMIT.
ARG NEXT_PUBLIC_ARCTEN_VERSION=0.1.0
ENV ARCTEN_API_ORIGIN=$ARCTEN_API_ORIGIN ARCTEN_MCP_ORIGIN=$ARCTEN_MCP_ORIGIN NEXT_PUBLIC_ARCTEN_SENTRY_DSN=$NEXT_PUBLIC_ARCTEN_SENTRY_DSN NEXT_TELEMETRY_DISABLED=1 \
    NEXT_PUBLIC_ARCTEN_VERSION=$NEXT_PUBLIC_ARCTEN_VERSION
RUN pnpm --filter @arcten/web build

FROM deps AS cli-build
COPY apps/cli/tsconfig.json apps/cli/
COPY apps/cli/src apps/cli/src
RUN pnpm --filter @arcten/cli build

FROM deps AS mcp-build
COPY apps/mcp/tsconfig.json apps/mcp/
COPY apps/mcp/src apps/mcp/src
RUN pnpm --filter @arcten/mcp-server build && pnpm --filter @arcten/mcp-server deploy --prod --legacy /out/mcp

FROM core-build AS provider-runner-build
COPY apps/provider-runner apps/provider-runner
RUN pnpm --filter @arcten/provider-runner build && pnpm --filter @arcten/provider-runner deploy --prod --legacy /out/provider-runner

FROM core-build AS agent-build
COPY packages/observability packages/observability
COPY packages/contracts/agent.proto packages/contracts/
COPY apps/agent/tsconfig.json apps/agent/
COPY apps/agent/src apps/agent/src
RUN pnpm --filter @arcten/agent build
# Automatic agent releases: stamp the version from deploy/docker/agent-version.sh into the bundle, so
# the agent the panel serves and the signed release it rolls out report the same version. Kept last so
# a new version doesn't invalidate the cached agent build above.
ARG ARCTEN_AGENT_VERSION=
RUN if [ -n "$ARCTEN_AGENT_VERSION" ]; then node -e ' \
      const fs = require("fs"); const f = "apps/agent/dist/arcten-agent.mjs"; const v = process.env.ARCTEN_AGENT_VERSION; \
      if (!/^\d+\.\d+\.\d+(-[0-9A-Za-z.-]+)?$/.test(v)) throw new Error("Invalid ARCTEN_AGENT_VERSION " + v); \
      const src = fs.readFileSync(f, "utf8"); const re = /AGENT_VERSION = "[^"]+"/g; \
      if ((src.match(re) || []).length !== 1) { console.warn("Agent bundle has no single AGENT_VERSION; not stamping " + v); process.exit(0); } \
      fs.writeFileSync(f, src.replace(re, "AGENT_VERSION = \"" + v + "\"")); console.log("Stamped agent version " + v);'; fi

# What the finished images start from. They only run node, so the package managers that come with the
# Node image are removed, along with their vulnerabilities.
# The arcten user comes first and has fixed numbers: files saved in volumes belong to a number, not a name,
# and an Alpine package that adds its own user would otherwise shift it and lock Arcten out of them.
FROM node:22-alpine AS runtime
RUN addgroup -S -g 102 arcten && adduser -S -u 101 -G arcten arcten \
    && apk upgrade --no-cache && apk add --no-cache tini \
    && rm -rf /usr/local/lib/node_modules /opt/yarn-* /usr/local/bin/npm /usr/local/bin/npx /usr/local/bin/corepack /usr/local/bin/yarn /usr/local/bin/yarnpkg

FROM runtime AS api
# Shared with the provider runner through a volume, so it needs the same owner in every image.
RUN install -d -o arcten -g arcten -m 0700 /run/arcten-providers
WORKDIR /app
COPY --from=api-build --chown=arcten:arcten /out/api ./
COPY --from=api-build --chown=arcten:arcten /repo/apps/api/dist ./dist
COPY --chown=arcten:arcten database/migrations ./migrations
COPY --chown=arcten:arcten packages/contracts/agent.proto ./contracts/agent.proto
COPY --from=agent-build --chown=arcten:arcten /repo/apps/agent/dist ./agent-dist
COPY --chown=arcten:arcten deploy/linux/install-agent.sh ./agent-dist/install-agent.sh
COPY --chown=arcten:arcten deploy/linux/arcten-agent-launcher.sh ./agent-dist/arcten-agent-launcher.sh
COPY --chown=arcten:arcten deploy/linux/arcten-volume-quota-helper.mjs ./agent-dist/arcten-volume-quota-helper.mjs
ENV NODE_ENV=production ARCTEN_MIGRATIONS_DIR=/app/migrations ARCTEN_API_PORT=8080 \
    ARCTEN_PROTO_PATH=/app/contracts/agent.proto ARCTEN_AGENT_DIST_DIR=/app/agent-dist \
    ARCTEN_AGENT_INSTALLER=/app/agent-dist/install-agent.sh
USER arcten
EXPOSE 8080 8443
HEALTHCHECK --interval=15s --timeout=3s --retries=5 CMD wget -qO- http://127.0.0.1:8080/api/v1/health || exit 1
ENTRYPOINT ["/sbin/tini", "--"]
CMD ["node", "dist/main.js"]

FROM runtime AS worker
# Shared with the provider runner through a volume, so it needs the same owner in every image.
RUN install -d -o arcten -g arcten -m 0700 /run/arcten-providers
RUN mkdir -p /var/lib/arcten/ingress && chown -R arcten:arcten /var/lib/arcten
WORKDIR /app
COPY --from=worker-build --chown=arcten:arcten /out/worker ./
COPY --from=worker-build --chown=arcten:arcten /repo/apps/worker/dist ./dist
ENV NODE_ENV=production
USER arcten
ENTRYPOINT ["/sbin/tini", "--"]
CMD ["node", "dist/main.js"]

FROM runtime AS web
WORKDIR /app
COPY --from=web-build --chown=arcten:arcten /repo/apps/web/.next/standalone ./
COPY --from=web-build --chown=arcten:arcten /repo/apps/web/.next/static ./apps/web/.next/static
COPY --from=web-build --chown=arcten:arcten /repo/apps/web/public ./apps/web/public
ENV NODE_ENV=production PORT=3000 HOSTNAME=0.0.0.0 NEXT_TELEMETRY_DISABLED=1
USER arcten
EXPOSE 3000
ENTRYPOINT ["/sbin/tini", "--"]
CMD ["node", "apps/web/server.js"]

FROM runtime AS cli
WORKDIR /app
COPY --from=cli-build --chown=arcten:arcten /repo/apps/cli/dist ./dist
COPY --from=cli-build --chown=arcten:arcten /repo/apps/cli/package.json ./
ENV NODE_ENV=production
USER arcten
ENTRYPOINT ["node", "dist/main.js"]

# Runs hosting providers' official CLIs. They are downloaded from npm on the server at first start and are
# never part of this image: the Shockbyte CLI's licence doesn't allow handing out copies.
FROM runtime AS provider-runner
RUN install -d -o arcten -g arcten -m 0700 /run/arcten-providers /data
WORKDIR /app
COPY --from=provider-runner-build --chown=arcten:arcten /out/provider-runner ./
COPY --from=provider-runner-build --chown=arcten:arcten /repo/apps/provider-runner/dist ./dist
ENV NODE_ENV=production
USER arcten
HEALTHCHECK --interval=15s --timeout=5s --retries=5 CMD node -e "require('http').get({socketPath:'/run/arcten-providers/runner.sock',path:'/health'},r=>process.exit(r.statusCode===200?0:1)).on('error',()=>process.exit(1))"
ENTRYPOINT ["/sbin/tini", "--"]
CMD ["node", "dist/main.js"]

# The MCP server over HTTP, so Claude can connect by URL. It has no login of its own: every request
# carries the caller's Arcten API token, which is passed on to the API.
FROM runtime AS mcp
WORKDIR /app
COPY --from=mcp-build --chown=arcten:arcten /out/mcp ./
COPY --from=mcp-build --chown=arcten:arcten /repo/apps/mcp/dist ./dist
ENV NODE_ENV=production ARCTEN_API_ORIGIN=http://api:8080 ARCTEN_MCP_HOST=0.0.0.0 ARCTEN_MCP_PORT=8090
USER arcten
EXPOSE 8090
HEALTHCHECK --interval=15s --timeout=3s --retries=5 CMD wget -qO- http://127.0.0.1:8090/health || exit 1
ENTRYPOINT ["/sbin/tini", "--"]
CMD ["node", "dist/http.js"]
