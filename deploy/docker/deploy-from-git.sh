#!/usr/bin/env bash
# Fetch a pushed Arcten revision into an immutable release directory, then run
# the existing backup and health-gated control-plane upgrade against it.
set -Eeuo pipefail
umask 077

GITHUB_APP_CONFIG="${ARCTEN_GITHUB_APP_CONFIG:-/etc/arcten/github-app.env}"
if [[ -f "$GITHUB_APP_CONFIG" ]]; then
  set -a
  # This root-owned file contains only GitHub App identifiers and key path.
  # shellcheck disable=SC1090
  source "$GITHUB_APP_CONFIG"
  set +a
fi

INSTALL_ROOT="${ARCTEN_INSTALL_ROOT:-/opt/arcten}"
ENV_FILE="${ARCTEN_ENV_FILE:-$INSTALL_ROOT/deploy/docker/.env}"
REPO_URL="${ARCTEN_GIT_REPO_URL:-https://github.com/AnchorlightDev/Arcten.git}"
GIT_SSH_KEY="${ARCTEN_GIT_SSH_KEY:-/root/.ssh/arcten-github-deploy}"
GITHUB_APP_ID="${ARCTEN_GITHUB_APP_ID:-}"
GITHUB_INSTALLATION_ID="${ARCTEN_GITHUB_INSTALLATION_ID:-}"
GITHUB_APP_PRIVATE_KEY="${ARCTEN_GITHUB_APP_PRIVATE_KEY:-/etc/arcten/github-app.pem}"
REF="${1:-staging}"
EXPECTED_COMMIT="${2:-}"
RELEASES_DIR="${ARCTEN_RELEASES_DIR:-/opt/arcten-releases}"
BACKUP_DIR="${ARCTEN_UPDATE_BACKUP_DIR:-$INSTALL_ROOT/deploy/docker/backups}"
HEALTH_TIMEOUT_SECONDS="${ARCTEN_UPDATE_HEALTH_TIMEOUT_SECONDS:-180}"

[[ $EUID -eq 0 ]] || { echo "Run this script with sudo so it can build and update Docker services." >&2; exit 1; }
[[ -f "$ENV_FILE" ]] || { echo "Compose environment file not found: $ENV_FILE" >&2; exit 1; }
[[ -z "$EXPECTED_COMMIT" || "$EXPECTED_COMMIT" =~ ^[0-9a-f]{40}$ ]] || { echo "Expected commit must be a full 40-character SHA." >&2; exit 1; }
[[ "$REF" =~ ^[A-Za-z0-9][A-Za-z0-9._/-]{0,127}$ && "$REF" != *..* ]] || { echo "Invalid Git ref: $REF" >&2; exit 1; }
[[ "$REPO_URL" == https://* || "$REPO_URL" == ssh://* || "$REPO_URL" == git@* ]] || { echo "Use an HTTPS or SSH Git repository URL." >&2; exit 1; }
[[ "$HEALTH_TIMEOUT_SECONDS" =~ ^[1-9][0-9]{0,3}$ ]] && (( 10#$HEALTH_TIMEOUT_SECONDS <= 1800 )) || { echo "ARCTEN_UPDATE_HEALTH_TIMEOUT_SECONDS must be between 1 and 1800." >&2; exit 1; }
command -v git >/dev/null || { echo "git is required." >&2; exit 1; }
command -v docker >/dev/null || { echo "docker is required." >&2; exit 1; }
if [[ -n "$GITHUB_APP_ID" || -n "$GITHUB_INSTALLATION_ID" ]]; then
  [[ -n "$GITHUB_APP_ID" && -n "$GITHUB_INSTALLATION_ID" ]] || { echo "Set both ARCTEN_GITHUB_APP_ID and ARCTEN_GITHUB_INSTALLATION_ID." >&2; exit 1; }
  [[ "$REPO_URL" == https://github.com/AnchorlightDev/Arcten.git ]] || { echo "GitHub App authentication requires the Arcten HTTPS URL." >&2; exit 1; }
  [[ -r "$GITHUB_APP_PRIVATE_KEY" ]] || { echo "GitHub App private key not readable: $GITHUB_APP_PRIVATE_KEY" >&2; exit 1; }
  command -v curl >/dev/null || { echo "curl is required for GitHub App authentication." >&2; exit 1; }
  command -v openssl >/dev/null || { echo "openssl is required for GitHub App authentication." >&2; exit 1; }
  command -v python3 >/dev/null || { echo "python3 is required for GitHub App authentication." >&2; exit 1; }
  now="$(date +%s)"
  jwt_header="$(printf '%s' '{"alg":"RS256","typ":"JWT"}' | openssl base64 -A | tr '+/' '-_' | tr -d '=')"
  jwt_payload="$(python3 -c 'import base64,json,sys; app,now=sys.argv[1:]; raw=json.dumps({"iat":int(now)-30,"exp":int(now)+540,"iss":app},separators=(",",":" )).encode(); print(base64.urlsafe_b64encode(raw).decode().rstrip("="))' "$GITHUB_APP_ID" "$now")"
  jwt_unsigned="$jwt_header.$jwt_payload"
  jwt_signature="$(printf '%s' "$jwt_unsigned" | openssl dgst -sha256 -sign "$GITHUB_APP_PRIVATE_KEY" | openssl base64 -A | tr '+/' '-_' | tr -d '=')"
  app_jwt="$jwt_unsigned.$jwt_signature"
  token_response="$(curl --fail --silent --show-error --request POST \
    --header "Accept: application/vnd.github+json" \
    --header "Authorization: Bearer $app_jwt" \
    --header "X-GitHub-Api-Version: 2022-11-28" \
    --data '{"repositories":["Arcten"],"permissions":{"contents":"read"}}' \
    "https://api.github.com/app/installations/$GITHUB_INSTALLATION_ID/access_tokens")" || {
      echo "Could not mint a GitHub App installation token. Check app installation, IDs, and Contents: read permission." >&2
      exit 1
    }
  install_token="$(python3 -c 'import json,sys; print(json.load(sys.stdin)["token"])' <<<"$token_response")"
  unset token_response app_jwt jwt_signature jwt_unsigned jwt_payload jwt_header
  basic_auth="$(printf 'x-access-token:%s' "$install_token" | openssl base64 -A)"
  unset install_token
  export GIT_CONFIG_COUNT=1
  export GIT_CONFIG_KEY_0=http.extraheader
  export GIT_CONFIG_VALUE_0="AUTHORIZATION: basic $basic_auth"
  unset basic_auth
elif [[ -f "$GIT_SSH_KEY" && "$REPO_URL" == git@* ]]; then
  printf -v GIT_SSH_COMMAND 'ssh -i %q -o IdentitiesOnly=yes -o BatchMode=yes' "$GIT_SSH_KEY"
  export GIT_SSH_COMMAND
fi

mkdir -p -- "$RELEASES_DIR"
worktree="$(mktemp -d "$RELEASES_DIR/.incoming.XXXXXX")"
cleanup() {
  if [[ -n "${worktree:-}" && -d "$worktree" ]]; then
    rm -rf -- "$worktree"
  fi
}
trap cleanup EXIT

echo "Fetching $REF from $REPO_URL..."
if ! GIT_TERMINAL_PROMPT=0 git -c credential.helper= clone --depth 1 --single-branch --branch "$REF" "$REPO_URL" "$worktree"; then
  echo "Git fetch failed. For a private repository, configure an installed GitHub App with Contents: read, or an approved read-only credential." >&2
  exit 1
fi
if [[ -n "$EXPECTED_COMMIT" && "$(git -C "$worktree" rev-parse --verify HEAD)" != "$EXPECTED_COMMIT" ]]; then
  echo "$REF has moved on; fetching the scheduled commit $EXPECTED_COMMIT..."
  GIT_TERMINAL_PROMPT=0 git -C "$worktree" -c credential.helper= fetch --depth 1 origin "$EXPECTED_COMMIT" \
    && git -C "$worktree" checkout --quiet --detach FETCH_HEAD \
    || { echo "Could not fetch commit $EXPECTED_COMMIT." >&2; exit 1; }
fi
unset GIT_CONFIG_COUNT GIT_CONFIG_KEY_0 GIT_CONFIG_VALUE_0
commit="$(git -C "$worktree" rev-parse --verify HEAD)"
[[ -z "$EXPECTED_COMMIT" || "$commit" == "$EXPECTED_COMMIT" ]] || { echo "Checked-out commit $commit does not match $EXPECTED_COMMIT." >&2; exit 1; }
release_dir="$RELEASES_DIR/$commit"
[[ -f "$worktree/deploy/docker/upgrade-control-plane.sh" ]] || { echo "The selected revision has no control-plane upgrade script." >&2; exit 1; }

if [[ -e "$release_dir" ]]; then
  [[ -d "$release_dir/.git" ]] && [[ "$(git -C "$release_dir" rev-parse --verify HEAD)" == "$commit" ]] || {
    echo "Release destination exists but does not match commit $commit: $release_dir" >&2
    exit 1
  }
else
  mv -- "$worktree" "$release_dir"
  worktree=""
fi

echo "Deploying commit $commit from $release_dir"
ARCTEN_ENV_FILE="$ENV_FILE" \
ARCTEN_UPDATE_BACKUP_DIR="$BACKUP_DIR" \
ARCTEN_UPDATE_HEALTH_TIMEOUT_SECONDS="$HEALTH_TIMEOUT_SECONDS" \
  bash "$release_dir/deploy/docker/upgrade-control-plane.sh"
printf '%s\n' "$commit" > "$RELEASES_DIR/current-commit"
