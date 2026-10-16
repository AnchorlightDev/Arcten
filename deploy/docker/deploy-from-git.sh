#!/usr/bin/env bash
# Fetch a pushed Arcten revision into an immutable release directory, then run
# the existing backup and health-gated control-plane upgrade against it.
set -Eeuo pipefail
umask 077

INSTALL_ROOT="${ARCTEN_INSTALL_ROOT:-/opt/arcten}"
ENV_FILE="${ARCTEN_ENV_FILE:-$INSTALL_ROOT/deploy/docker/.env}"
REPO_URL="${ARCTEN_GIT_REPO_URL:-https://github.com/AnchorlightDev/Lodestar.git}"
REF="${1:-staging}"
RELEASES_DIR="${ARCTEN_RELEASES_DIR:-/opt/arcten-releases}"
BACKUP_DIR="${ARCTEN_UPDATE_BACKUP_DIR:-$INSTALL_ROOT/deploy/docker/backups}"
HEALTH_TIMEOUT_SECONDS="${ARCTEN_UPDATE_HEALTH_TIMEOUT_SECONDS:-180}"

[[ $EUID -eq 0 ]] || { echo "Run this script with sudo so it can build and update Docker services." >&2; exit 1; }
[[ -f "$ENV_FILE" ]] || { echo "Compose environment file not found: $ENV_FILE" >&2; exit 1; }
[[ "$REF" =~ ^[A-Za-z0-9][A-Za-z0-9._/-]{0,127}$ && "$REF" != *..* ]] || { echo "Invalid Git ref: $REF" >&2; exit 1; }
[[ "$REPO_URL" == https://* || "$REPO_URL" == ssh://* || "$REPO_URL" == git@* ]] || { echo "Use an HTTPS or SSH Git repository URL." >&2; exit 1; }
[[ "$HEALTH_TIMEOUT_SECONDS" =~ ^[1-9][0-9]{0,3}$ ]] && (( 10#$HEALTH_TIMEOUT_SECONDS <= 1800 )) || { echo "ARCTEN_UPDATE_HEALTH_TIMEOUT_SECONDS must be between 1 and 1800." >&2; exit 1; }
command -v git >/dev/null || { echo "git is required." >&2; exit 1; }
command -v docker >/dev/null || { echo "docker is required." >&2; exit 1; }

mkdir -p -- "$RELEASES_DIR"
worktree="$(mktemp -d "$RELEASES_DIR/.incoming.XXXXXX")"
cleanup() {
  if [[ -n "${worktree:-}" && -d "$worktree" ]]; then
    rm -rf -- "$worktree"
  fi
}
trap cleanup EXIT

echo "Fetching $REF from $REPO_URL..."
git clone --depth 1 --single-branch --branch "$REF" "$REPO_URL" "$worktree"
commit="$(git -C "$worktree" rev-parse --verify HEAD)"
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
