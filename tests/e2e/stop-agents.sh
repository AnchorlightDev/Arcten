#!/usr/bin/env bash
# Stops test agents and their restart loops (kept in a file so the pattern never matches the caller's own shell).
for p in $(pgrep -f 'lodestar-agent-launcher|lodestar-agent.mjs run|agent.mjs run'); do [ "$p" != "$$" ] && kill "$p" 2>/dev/null; done
sleep 1
docker rm -f $(docker ps -aq --filter name=e2e-upd --filter name=ls-) >/dev/null 2>&1 || true
exit 0
