#!/usr/bin/env bash
# Claim and apply one scheduled control-plane update. Run on the host, never in a container.
set -Eeuo pipefail
umask 077

# The update checks out a new commit, which rewrites this very file. Bash reads a script as it runs,
# so it would carry on from the old byte offset in the new file and die before reporting back.
# Run from a private copy instead.
if [[ -z "${ARCTEN_UPDATER_SELF_COPY:-}" ]]; then
  self_copy="$(mktemp "${TMPDIR:-/tmp}/arcten-updater.XXXXXX")"
  cp -- "$0" "$self_copy"
  ARCTEN_UPDATER_SELF_COPY="$self_copy" exec bash "$self_copy" "$@"
fi

API_URL="${ARCTEN_UPDATER_API_URL:?Set ARCTEN_UPDATER_API_URL to the public Arcten API URL}"
API_BASE="${API_URL%/}/api/v1"
REPO_DIR="${ARCTEN_UPDATER_REPO_DIR:-/opt/arcten}"
TOKEN_FILE="${ARCTEN_UPDATER_TOKEN_FILE:-/etc/arcten/updater.token}"
UPGRADE_SCRIPT="${ARCTEN_UPGRADE_SCRIPT:-$REPO_DIR/deploy/docker/upgrade-control-plane.sh}"
LOG_DIR="${ARCTEN_UPDATER_LOG_DIR:-/var/lib/arcten-updater}"

[[ "$API_URL" == https://* ]] || { echo "Updater API URL must use HTTPS." >&2; exit 2; }
[[ -r "$TOKEN_FILE" ]] || { echo "Updater token file is not readable: $TOKEN_FILE" >&2; exit 2; }
command -v curl >/dev/null && command -v jq >/dev/null && command -v git >/dev/null && command -v flock >/dev/null || { echo "curl, jq, git and flock are required." >&2; exit 2; }
mkdir -p -- "$LOG_DIR"
exec {lock_fd}>"$LOG_DIR/.updater.lock"
flock -n "$lock_fd" || exit 0
TOKEN="$(<"$TOKEN_FILE")"
# Panel-created tokens are arcupd_…; install.sh writes 64 hex characters. Both are accepted.
[[ "$TOKEN" =~ ^arcupd_[A-Za-z0-9_-]{40,60}$ || "$TOKEN" =~ ^[0-9a-f]{64}$ ]] || { echo "Updater token file has an invalid token." >&2; exit 2; }
CURL_CONFIG="$(mktemp "$LOG_DIR/.curl-config.XXXXXX")"
trap 'rm -f -- "$CURL_CONFIG" "$ARCTEN_UPDATER_SELF_COPY"' EXIT
chmod 600 "$CURL_CONFIG"
printf 'header = "Authorization: Bearer %s"\n' "$TOKEN" >"$CURL_CONFIG"

api_post() {
  local path="$1" payload="$2"
  curl --fail --silent --show-error --max-time 30 --retry 2 --retry-delay 2 \
    --config "$CURL_CONFIG" --url "$API_BASE/$path" --request POST \
    --header 'Content-Type: application/json' --data-binary "$payload"
}

HOST="$(hostname -f 2>/dev/null || hostname)"
# The repo may be owned by a different user (e.g. the deploy script extracts as root).
rgit() { git -c safe.directory="$REPO_DIR" -C "$REPO_DIR" "$@"; }
INSTALLED="$(rgit rev-parse HEAD 2>/dev/null || true)"
[[ "$INSTALLED" =~ ^[0-9a-f]{40}$ ]] || INSTALLED=""
CLAIM="$(jq -cn --arg host "$HOST" --arg installed "$INSTALLED" '{host:$host} + (if $installed == "" then {} else {installedCommit:$installed} end)')"
RESPONSE="$(api_post updater/claim "$CLAIM")"
RUN_ID="$(jq -r '.run.id // empty' <<<"$RESPONSE")"
[[ -n "$RUN_ID" ]] || exit 0
BRANCH="$(jq -r '.run.branch' <<<"$RESPONSE")"
COMMIT="$(jq -r '.run.commitSha' <<<"$RESPONSE")"
[[ "$RUN_ID" =~ ^[0-9a-f-]{36}$ && "$COMMIT" =~ ^[0-9a-f]{40}$ && "$BRANCH" =~ ^[A-Za-z0-9][A-Za-z0-9._/-]{0,127}$ && "$BRANCH" != *..* ]] || { echo "Panel returned an invalid update claim." >&2; exit 2; }

RUN_LOG="$LOG_DIR/$RUN_ID.log"
: >"$RUN_LOG"

# Live log: send the tail of the run log to the panel every 5 seconds while the update runs, so
# Platform updates can show progress. Failures are ignored (the panel restarts during the update).
stream_log() {
  local last=""
  while sleep 5; do
    local tail_now
    tail_now="$(tail -c 60000 "$RUN_LOG" 2>/dev/null || true)"
    [[ "$tail_now" == "$last" ]] && continue
    last="$tail_now"
    jq -cn --arg log "$tail_now" '{logTail:$log}' | curl --silent --max-time 10 --config "$CURL_CONFIG" \
      --url "$API_BASE/updater/runs/$RUN_ID/log" --request PUT --header 'Content-Type: application/json' --data-binary @- >/dev/null 2>&1 || true
  done
}
stream_log &
STREAM_PID=$!
trap 'kill "$STREAM_PID" 2>/dev/null || true; rm -f -- "$CURL_CONFIG" "$ARCTEN_UPDATER_SELF_COPY"' EXIT
STATUS=failed
DEPLOYED=""
ERROR="Update failed before the health gate completed. See the host log for details."
if {
  echo "Claimed control-plane update $RUN_ID for $COMMIT ($BRANCH)."
  # Only edits to tracked files block an update. Untracked files (backups, .env, build output) are
  # left alone by the checkout and don't count.
  CHANGED="$(rgit status --porcelain --untracked-files=no)"
  if [[ -n "$CHANGED" ]]; then
    echo "Refusing update because these tracked files in $REPO_DIR were changed on the host:" >&2
    echo "$CHANGED" >&2
    echo "Discard them with: sudo -u arcten git -C $REPO_DIR checkout -- . (or commit them upstream), then retry." >&2
    exit 1
  fi
  rgit fetch --no-tags origin "+refs/heads/$BRANCH:refs/remotes/origin/arcten-update" || exit 1
  rgit cat-file -e "$COMMIT^{commit}" || exit 1
  rgit merge-base --is-ancestor "$COMMIT" refs/remotes/origin/arcten-update || exit 1
  rgit checkout --detach "$COMMIT" || exit 1
  [[ -f "$UPGRADE_SCRIPT" ]] || { echo "Upgrade script is missing: $UPGRADE_SCRIPT" >&2; exit 1; }
  bash "$UPGRADE_SCRIPT" || exit 1
} 2>&1 | tee "$RUN_LOG"; then
  STATUS=succeeded
  DEPLOYED="$COMMIT"
  ERROR=""
else
  STATUS=failed
fi

# Sign and publish the agent this build serves (when agent code changed). The report below then rolls
# it out. A failure here doesn't undo a healthy control-plane update; it's recorded in the run log.
if [[ "$STATUS" == succeeded ]]; then
  PUBLISH_SCRIPT="$REPO_DIR/deploy/docker/publish-agent-release.sh"
  if [[ -f "$PUBLISH_SCRIPT" ]]; then
    { ARCTEN_UPDATER_API_URL="$API_URL" ARCTEN_UPDATER_TOKEN_FILE="$TOKEN_FILE" bash "$PUBLISH_SCRIPT" \
        || echo "Automatic agent release failed; the control plane update itself succeeded."; } 2>&1 | tee -a "$RUN_LOG"
  fi
fi

kill "$STREAM_PID" 2>/dev/null || true
wait "$STREAM_PID" 2>/dev/null || true
LOG_TAIL="$(tail -c 60000 "$RUN_LOG" 2>/dev/null || true)"
REPORT="$(jq -cn --arg status "$STATUS" --arg commit "$DEPLOYED" --arg log "$LOG_TAIL" --arg error "$ERROR" \
  '{status:$status,deployedCommit:($commit|if .=="" then null else . end),logTail:$log,error:($error|if .=="" then null else . end)}')"
# The panel may still be coming back up behind its tunnel after the restart, so keep trying for a few
# minutes. If it never gets through, the next claim settles the run from the installed commit.
for attempt in 1 2 3 4 5 6 7 8 9 10; do
  api_post "updater/runs/$RUN_ID/report" "$REPORT" >/dev/null && break
  [[ "$attempt" == 10 ]] && echo "Could not report run $RUN_ID to the panel; it will be settled on the next check." >&2
  sleep 20
done
[[ "$STATUS" == succeeded ]]
