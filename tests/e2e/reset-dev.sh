#!/usr/bin/env bash
# Wipes the local dev database and restarts the API so a fresh bootstrap token is issued.
set -euo pipefail
stop_api() { for p in $(pgrep -x node); do [ "$(readlink /proc/$p/cwd 2>/dev/null)" = "$(cd "$(dirname "$0")/../../apps/api" && pwd)" ] && kill "$p"; done; return 0; }
stop_api
sleep 1
su postgres -c "psql -q -c 'DROP DATABASE IF EXISTS lodestar WITH (FORCE)' -c 'CREATE DATABASE lodestar OWNER lodestar'"
"$(dirname "$0")/start-api.sh" >/dev/null
for i in $(seq 1 30); do grep -aq lsb_ /tmp/api.log 2>/dev/null && break; sleep 0.5; done
grep -ao 'lsb_[A-Za-z0-9_-]*' /tmp/api.log | tail -1
