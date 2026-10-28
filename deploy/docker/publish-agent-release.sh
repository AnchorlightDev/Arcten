#!/usr/bin/env bash
# Sign the agent bundle the running API serves with this host's release key and publish it, so nodes
# update themselves. Run on the control-plane host after a successful upgrade (the host updater and
# install.sh call it). It does nothing unless the bundle is an automatic build (see agent-version.sh)
# and the key exists; an already-published version is skipped.
#
#   bash deploy/docker/publish-agent-release.sh [--rollout]
#
# The key never enters the panel: signing runs in a throwaway, network-less container from the API
# image (for its Ed25519 packaging code), fed over stdin. The panel then verifies the signature
# against the trusted keys like any uploaded release.
set -Eeuo pipefail
umask 077

SCRIPT_DIR="$(cd -- "$(dirname -- "${BASH_SOURCE[0]}")" && pwd)"
REPO_DIR="$(cd -- "$SCRIPT_DIR/../.." && pwd)"
ENV_FILE="${ARCTEN_ENV_FILE:-$SCRIPT_DIR/.env}"
KEY_FILE="${ARCTEN_AGENT_RELEASE_KEY:-/etc/arcten/agent-release.key}"
TOKEN_FILE="${ARCTEN_UPDATER_TOKEN_FILE:-/etc/arcten/updater.token}"
UPDATER_ENV="${ARCTEN_UPDATER_ENV_FILE:-/etc/arcten/updater.env}"
ROLLOUT=false
[[ "${1:-}" == "--rollout" ]] && ROLLOUT=true

if [[ -z "${ARCTEN_UPDATER_API_URL:-}" && -r "$UPDATER_ENV" ]]; then
  ARCTEN_UPDATER_API_URL="$(sed -n 's/^ARCTEN_UPDATER_API_URL=//p' "$UPDATER_ENV" | head -n 1)"
fi
[[ -r "$KEY_FILE" ]] || { echo "No agent release key at $KEY_FILE; skipping the automatic agent release."; exit 0; }
[[ -r "$TOKEN_FILE" && "${ARCTEN_UPDATER_API_URL:-}" == https://* ]] || { echo "Host updater isn't configured (token or API URL missing); skipping the automatic agent release."; exit 0; }
command -v jq >/dev/null && command -v curl >/dev/null && command -v base64 >/dev/null || { echo "curl, jq and base64 are required." >&2; exit 1; }

compose=(docker compose -f "$SCRIPT_DIR/compose.yml" --env-file "$ENV_FILE")
api_id="$("${compose[@]}" ps -q api)"
[[ -n "$api_id" ]] || { echo "The API container isn't running." >&2; exit 1; }
image="$(docker inspect --format '{{.Image}}' "$api_id")"

WORK="$(mktemp -d)"
trap 'rm -rf -- "$WORK"' EXIT
docker cp "$api_id:/app/agent-dist/arcten-agent.mjs" "$WORK/arcten-agent.mjs" >/dev/null
docker cp "$api_id:/app/agent-dist/agent.proto" "$WORK/agent.proto" >/dev/null
version="$(grep -o 'AGENT_VERSION = "[^"]*"' "$WORK/arcten-agent.mjs" | head -n 1 | sed 's/.*"\(.*\)"/\1/')"
if [[ ! "$version" =~ ^[0-9]+\.[0-9]+\.[0-9]+-auto\.[0-9]+$ ]]; then
  echo "The served agent ($version) isn't an automatic build; skipping the automatic agent release."
  exit 0
fi

commit="$(git -c safe.directory="$REPO_DIR" -C "$REPO_DIR" log -1 --format='%h %s' 2>/dev/null | cut -c1-200 || true)"
base64 -w0 "$WORK/arcten-agent.mjs" >"$WORK/agent.b64"
base64 -w0 "$WORK/agent.proto" >"$WORK/proto.b64"
jq -n --rawfile key "$KEY_FILE" --arg version "$version" --arg notes "Automatic build${commit:+ from $commit}" \
  --rawfile agent "$WORK/agent.b64" --rawfile proto "$WORK/proto.b64" \
  '{key:$key, version:$version, notes:$notes, files:{"arcten-agent.mjs":$agent, "agent.proto":$proto}}' >"$WORK/sign-input.json"

docker run --rm -i --network none --read-only --cap-drop ALL --security-opt no-new-privileges --entrypoint node "$image" --input-type=module -e '
  import { createPackage } from "/app/dist/release-format.js";
  let raw = ""; for await (const chunk of process.stdin) raw += chunk;
  const i = JSON.parse(raw);
  const files = Object.fromEntries(Object.entries(i.files).map(([name, b64]) => [name, Buffer.from(b64, "base64")]));
  process.stdout.write(JSON.stringify({ package: createPackage({ privateKeyPem: i.key, version: i.version, channel: "stable", files, notes: i.notes }), notes: i.notes }));
' <"$WORK/sign-input.json" >"$WORK/signed.json"
rm -f -- "$WORK/sign-input.json"

jq --argjson rollout "$ROLLOUT" '. + {rollout: $rollout}' "$WORK/signed.json" >"$WORK/publish.json"
TOKEN="$(<"$TOKEN_FILE")"
printf 'header = "Authorization: Bearer %s"\n' "$TOKEN" >"$WORK/curl-config"
# Right after an upgrade the panel may still be starting behind its tunnel, so keep trying for a few
# minutes. Without this the release is never published and the post-update rollout finds nothing new.
result=""
for attempt in 1 2 3 4 5 6 7 8 9 10; do
  code="$(curl --silent --max-time 120 --config "$WORK/curl-config" --output "$WORK/response.json" --write-out '%{http_code}' \
    --url "${ARCTEN_UPDATER_API_URL%/}/api/v1/updater/agent-releases" --request POST \
    --header 'Content-Type: application/json' --data-binary "@$WORK/publish.json" || true)"
  result="$(cat "$WORK/response.json" 2>/dev/null || true)"
  [[ "$code" == 2?? ]] && break
  # A 4xx is a real rejection (bad signature, untrusted key, bad token): retrying won't help.
  # Connection failures (000) and 5xx while the panel starts are retried.
  [[ "$code" == 4?? ]] && { echo "Publishing agent $version was rejected (HTTP $code): $result" >&2; exit 1; }
  [[ "$attempt" == 10 ]] && { echo "Publishing agent $version failed after $attempt attempts (HTTP $code): $result" >&2; exit 1; }
  echo "The panel isn't accepting the agent release yet (HTTP $code, attempt $attempt); retrying in 20s."
  sleep 20
done
if [[ "$(jq -r '.created' <<<"$result")" == true ]]; then
  echo "Published agent release $version."
else
  echo "Agent release $version was already published."
fi
