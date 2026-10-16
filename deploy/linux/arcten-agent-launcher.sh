#!/bin/sh
# Arcten agent launcher. Installed once by install-agent.sh and never replaced by auto-updates,
# so a broken release can always be rolled back.
#
#   arcten-agent-launcher <node-binary> <install-prefix> <state-dir>
#
# Runs releases/current if an update installed one, otherwise the copy in <install-prefix>.
# If a just-installed version fails to start 3 times without confirming, points `current`
# back at the previous version (the agent itself handles "started but couldn't reconnect").
set -eu
NODE="$1"; PREFIX="$2"; STATE="$3"
REL="$STATE/releases"

is_release_dir() {
  candidate="$1"
  case "$candidate" in "$REL/"*) ;; *) return 1 ;; esac
  name=${candidate#"$REL/"}
  case "$name" in ''|*/*|*[!0-9A-Za-z.-]*) return 1 ;; esac
  [ ! -L "$candidate" ] && [ -f "$candidate/arcten-agent.mjs" ] && [ ! -L "$candidate/arcten-agent.mjs" ] \
    && [ -f "$candidate/agent.proto" ] && [ ! -L "$candidate/agent.proto" ]
}

if [ -f "$REL/pending.json" ]; then
  n=$(cat "$REL/pending.attempts" 2>/dev/null || echo 0)
  case "$n" in ''|*[!0-9]*) n=0 ;; esac
  [ "${#n}" -le 6 ] || n=0
  n=$((n + 1))
  attempts_tmp="$REL/pending.attempts.$$"
  printf '%s\n' "$n" > "$attempts_tmp"
  mv -f "$attempts_tmp" "$REL/pending.attempts"
  if [ "$n" -gt 3 ]; then
    prev=$(cat "$REL/previous" 2>/dev/null || echo builtin)
    ver=$(sed -n 's/.*"version":"\([^"]*\)".*/\1/p' "$REL/pending.json")
    from=$(sed -n 's/.*"from":"\([^"]*\)".*/\1/p' "$REL/pending.json")
    safe_prev=0
    is_release_dir "$prev" && safe_prev=1
    if [ "$prev" = "builtin" ] || [ "$safe_prev" -ne 1 ]; then
      rm -f "$REL/current"
    else
      rm -f "$REL/current.tmp"
      ln -s "$prev" "$REL/current.tmp" && mv -Tf "$REL/current.tmp" "$REL/current"
    fi
    rollback_tmp="$REL/rolled-back.json.$$"
    printf '{"from":"%s","to":"%s","reason":"%s","at":"%s"}\n' "$ver" "$from" \
      "Version $ver failed to start 3 times; the launcher restored $from." "$(date -u +%Y-%m-%dT%H:%M:%SZ)" > "$rollback_tmp"
    mv -f "$rollback_tmp" "$REL/rolled-back.json"
    rm -f "$REL/pending.json" "$REL/pending.attempts"
    echo "arcten-agent-launcher: $ver failed to start; rolled back to $from" >&2
  fi
fi

DIR="$PREFIX"
current_target=$(readlink -f "$REL/current" 2>/dev/null || true)
is_release_dir "$current_target" && DIR="$REL/current"
export ARCTEN_AGENT_LAUNCHER=1
exec "$NODE" "$DIR/arcten-agent.mjs" run --state-dir "$STATE" --proto "$DIR/agent.proto"
