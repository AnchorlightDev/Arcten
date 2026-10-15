#!/usr/bin/env bash
# Restarts the dev worker.
# Stop node processes whose working directory is the given app (exact, no pattern guessing).
stop_app() { for p in $(pgrep -x node; pgrep -f "npm exec"); do [ "$(readlink /proc/$p/cwd 2>/dev/null)" = "$1" ] && kill "$p" 2>/dev/null; done; return 0; }
stop_app "$(cd "$(dirname "$0")/../../apps/worker" && pwd)"
sleep 0.5
cd "$(dirname "$0")/../../apps/worker"
LODESTAR_DATABASE_URL=${LODESTAR_DATABASE_URL:-postgres://lodestar:lodestar_dev@localhost:5432/lodestar} nohup npx tsx src/main.ts > /tmp/worker.log 2>&1 &
sleep 2; head -1 /tmp/worker.log
