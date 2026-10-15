#!/usr/bin/env bash
# Restarts the dev API (keeps the database).
# Stop node processes whose working directory is the given app (exact, no pattern guessing).
stop_app() { for p in $(pgrep -x node; pgrep -f "npm exec"); do [ "$(readlink /proc/$p/cwd 2>/dev/null)" = "$1" ] && kill "$p" 2>/dev/null; done; return 0; }
stop_app "$(cd "$(dirname "$0")/../../apps/api" && pwd)"
sleep 1
cd "$(dirname "$0")/../../apps/api"
LODESTAR_ALLOW_LOCAL_GIT=1 LODESTAR_ALLOW_HTTP_DOWNLOADS=1 LODESTAR_DATABASE_URL=${LODESTAR_DATABASE_URL:-postgres://lodestar:lodestar_dev@localhost:5432/lodestar} nohup npx tsx src/main.ts > /tmp/api.log 2>&1 &
for i in $(seq 1 40); do curl -sf localhost:8080/api/v1/health >/dev/null && break; sleep 0.5; done
curl -s localhost:8080/api/v1/health; echo
