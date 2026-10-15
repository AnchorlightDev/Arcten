#!/bin/sh
# Lodestar agent launcher. Installed once by install-agent.sh and never replaced by auto-updates,
# so a broken release can always be rolled back.
#
#   lodestar-agent-launcher <node-binary> <install-prefix> <state-dir>
#
# Runs releases/current if an update installed one, otherwise the copy in <install-prefix>.
# If a just-installed version fails to start 3 times without confirming, points `current`
# back at the previous version (the agent itself handles "started but couldn't reconnect").
set -eu
NODE="$1"; PREFIX="$2"; STATE="$3"
REL="$STATE/releases"

if [ -f "$REL/pending.json" ]; then
  n=$(cat "$REL/pending.attempts" 2>/dev/null || echo 0)
  n=$((n + 1))
  echo "$n" > "$REL/pending.attempts"
  if [ "$n" -gt 3 ]; then
    prev=$(cat "$REL/previous" 2>/dev/null || echo builtin)
    ver=$(sed -n 's/.*"version":"\([^"]*\)".*/\1/p' "$REL/pending.json")
    from=$(sed -n 's/.*"from":"\([^"]*\)".*/\1/p' "$REL/pending.json")
    if [ "$prev" = "builtin" ] || [ ! -f "$prev/lodestar-agent.mjs" ]; then
      rm -f "$REL/current"
    else
      ln -sfn "$prev" "$REL/current.tmp" && mv -Tf "$REL/current.tmp" "$REL/current"
    fi
    printf '{"from":"%s","to":"%s","reason":"%s","at":"%s"}\n' "$ver" "$from" \
      "Version $ver failed to start 3 times; the launcher restored $from." "$(date -u +%Y-%m-%dT%H:%M:%SZ)" > "$REL/rolled-back.json"
    rm -f "$REL/pending.json" "$REL/pending.attempts"
    echo "lodestar-agent-launcher: $ver failed to start; rolled back to $from" >&2
  fi
fi

DIR="$PREFIX"
[ -f "$REL/current/lodestar-agent.mjs" ] && DIR="$REL/current"
export LODESTAR_AGENT_LAUNCHER=1
exec "$NODE" "$DIR/lodestar-agent.mjs" run --state-dir "$STATE" --proto "$DIR/agent.proto"
