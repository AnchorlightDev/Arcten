#!/usr/bin/env bash
# Prints the agent version to stamp into this checkout's build, for automatic agent releases.
#
#   <major>.<minor>.<patch+1>-auto.<unix time of the last commit that changed agent code>
#
# It's above the AGENT_VERSION in apps/agent/src/agent.ts (so nodes on that release accept it), it
# only moves when agent code changes (rebuilding the panel alone doesn't create a new agent release),
# and a later hand-bumped AGENT_VERSION still sorts above every automatic build of the previous one.
# Prints nothing when it can't tell (no git history), and the build keeps the plain AGENT_VERSION.
set -euo pipefail
REPO="${1:-$(cd -- "$(dirname -- "${BASH_SOURCE[0]}")/../.." && pwd)}"
base="$(sed -n 's/^export const AGENT_VERSION = "\([0-9]*\.[0-9]*\.[0-9]*\)";$/\1/p' "$REPO/apps/agent/src/agent.ts" | head -n 1)"
[[ "$base" =~ ^([0-9]+)\.([0-9]+)\.([0-9]+)$ ]] || exit 0
major="${BASH_REMATCH[1]}" minor="${BASH_REMATCH[2]}" patch="${BASH_REMATCH[3]}"
ct="$(git -c safe.directory="$REPO" -C "$REPO" log -1 --format=%ct -- apps/agent packages/contracts packages/observability pnpm-lock.yaml 2>/dev/null || true)"
[[ "$ct" =~ ^[0-9]+$ ]] || exit 0
echo "$major.$minor.$((10#$patch + 1))-auto.$ct"
