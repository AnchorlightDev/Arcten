#!/usr/bin/env bash
# Build, back up, and apply a control-plane upgrade with health gates.
set -Eeuo pipefail
umask 077

SCRIPT_DIR="$(cd -- "$(dirname -- "${BASH_SOURCE[0]}")" && pwd)"
COMPOSE_FILE="$SCRIPT_DIR/compose.yml"
ENV_FILE="${ARCTEN_ENV_FILE:-$SCRIPT_DIR/.env}"
BACKUP_DIR="${ARCTEN_UPDATE_BACKUP_DIR:-$SCRIPT_DIR/backups}"
HEALTH_TIMEOUT_SECONDS="${ARCTEN_UPDATE_HEALTH_TIMEOUT_SECONDS:-120}"
UPDATE_SOURCE="${ARCTEN_UPDATE_SOURCE:-build}"

[[ -f "$ENV_FILE" ]] || { echo "Environment file not found: $ENV_FILE (set ARCTEN_ENV_FILE to override)." >&2; exit 1; }
[[ "$HEALTH_TIMEOUT_SECONDS" =~ ^[1-9][0-9]{0,3}$ ]] && (( 10#$HEALTH_TIMEOUT_SECONDS <= 1800 )) || { echo "ARCTEN_UPDATE_HEALTH_TIMEOUT_SECONDS must be between 1 and 1800." >&2; exit 1; }
[[ "$UPDATE_SOURCE" == "build" || "$UPDATE_SOURCE" == "published" ]] || { echo "ARCTEN_UPDATE_SOURCE must be build or published." >&2; exit 1; }
if [[ "$UPDATE_SOURCE" == "published" ]]; then
  ARCTEN_VERSION="$(sed -n 's/.*"version"[[:space:]]*:[[:space:]]*"\([^"]*\)".*/\1/p' "$SCRIPT_DIR/../../package.json" | head -n 1)"
  [[ "$ARCTEN_VERSION" =~ ^[0-9]+\.[0-9]+\.[0-9]+$ ]] || { echo "Could not read a stable package version from the managed checkout." >&2; exit 1; }
  export ARCTEN_VERSION
fi
command -v docker >/dev/null || { echo "docker is required." >&2; exit 1; }
command -v flock >/dev/null || { echo "flock is required to prevent concurrent control-plane upgrades." >&2; exit 1; }
mkdir -p -- "$BACKUP_DIR"
exec {upgrade_lock_fd}>"$BACKUP_DIR/.control-plane-upgrade.lock"
flock -n "$upgrade_lock_fd" || { echo "Another control-plane upgrade is already running (lock: $BACKUP_DIR/.control-plane-upgrade.lock)." >&2; exit 1; }

compose=(docker compose -f "$COMPOSE_FILE" --env-file "$ENV_FILE")
# Stamp the build with the checked-out commit (shown in the panel footer).
ARCTEN_COMMIT="$(git -c safe.directory="$SCRIPT_DIR/../.." -C "$SCRIPT_DIR/../.." rev-parse --short=12 HEAD 2>/dev/null || true)"
export ARCTEN_COMMIT
# Agent version for automatic agent releases (bumps only when agent code changes).
ARCTEN_AGENT_VERSION="$(bash "$SCRIPT_DIR/agent-version.sh" "$SCRIPT_DIR/../.." 2>/dev/null || true)"
export ARCTEN_AGENT_VERSION
"${compose[@]}" config --quiet

if [[ "$UPDATE_SOURCE" == "published" ]]; then
  echo "Pulling published Arcten ${ARCTEN_VERSION} images before changing the running stack..."
  "${compose[@]}" pull api worker web
else
  # Detect which services have source changes since the last deployed image was built.
  # Falls back to building everything when there is no prior image or git history is unavailable.
  build_targets=()
  last_built_commit="$(docker inspect --format '{{index .Config.Labels "org.opencontainers.image.revision"}}' \
    "$("${compose[@]}" ps -q api 2>/dev/null || true)" 2>/dev/null || true)"
  if [[ -n "$last_built_commit" ]] && git -C "$SCRIPT_DIR/../.." cat-file -e "$last_built_commit^{commit}" 2>/dev/null; then
    changed="$(git -C "$SCRIPT_DIR/../.." diff --name-only "$last_built_commit" HEAD 2>/dev/null || true)"
    if [[ -n "$changed" ]]; then
      # Shared code (packages, lockfile, Dockerfile, tsconfig) triggers a full rebuild
      if echo "$changed" | grep -qE '^(packages/|pnpm-lock\.yaml|pnpm-workspace\.yaml|package\.json|tsconfig\.base\.json|deploy/docker/Dockerfile)'; then
        build_targets=(api worker web)
      else
        echo "$changed" | grep -qE '^apps/api/|^database/' && build_targets+=(api)
        echo "$changed" | grep -qE '^apps/worker/' && build_targets+=(worker)
        echo "$changed" | grep -qE '^apps/web/' && build_targets+=(web)
      fi
    fi
  fi
  if [[ ${#build_targets[@]} -eq 0 ]]; then
    build_targets=(api worker web)
  fi
  echo "Building ${build_targets[*]} before changing the running stack..."
  "${compose[@]}" build "${build_targets[@]}"
fi

# The backup is encrypted with age. With no recipient configured, age asks for a passphrase, which
# the host updater (no terminal) can't answer. So: use ARCTEN_AGE_RECIPIENT from the environment or
# .env, otherwise (unattended) a host-local age key kept beside the backups, created on first use.
if [[ -z "${ARCTEN_AGE_RECIPIENT:-}" ]]; then
  ARCTEN_AGE_RECIPIENT="$(sed -n -E 's/^[[:space:]]*(export[[:space:]]+)?ARCTEN_AGE_RECIPIENT[[:space:]]*=[[:space:]]*"?([^"[:space:]]+)"?.*/\2/p' "$ENV_FILE" | tail -n 1)"
fi
if [[ -z "${ARCTEN_AGE_RECIPIENT:-}" && ! -t 0 ]]; then
  command -v age-keygen >/dev/null || { echo "age-keygen is required to create the unattended backup key (it ships with age)." >&2; exit 1; }
  IDENTITY_FILE="${ARCTEN_AGE_IDENTITY_FILE:-$BACKUP_DIR/backup-identity.txt}"
  if [[ ! -s "$IDENTITY_FILE" ]]; then
    age-keygen -o "$IDENTITY_FILE" 2>/dev/null
    chmod 600 "$IDENTITY_FILE"
    echo "Created an age key for unattended backups: $IDENTITY_FILE"
    echo "Copy it somewhere safe off this host; it's needed to restore these backups (age -d -i $IDENTITY_FILE ...)."
  fi
  ARCTEN_AGE_RECIPIENT="$(age-keygen -y "$IDENTITY_FILE")"
fi
[[ -z "${ARCTEN_AGE_RECIPIENT:-}" ]] || export ARCTEN_AGE_RECIPIENT

echo "Creating a control-plane backup before starting the upgrade..."
ARCTEN_ENV_FILE="$ENV_FILE" bash "$SCRIPT_DIR/backup-control-plane.sh" "$BACKUP_DIR"

echo "Ensuring stateful dependencies are running..."
"${compose[@]}" up -d postgres redis

echo "Starting the API first; database migrations run during API startup..."
if [[ "$UPDATE_SOURCE" == "published" ]]; then
  "${compose[@]}" up -d --no-deps --no-build api
else
  "${compose[@]}" up -d --no-deps --build api
fi

deadline=$((SECONDS + 10#$HEALTH_TIMEOUT_SECONDS))
api_id=""
health=""
until (( SECONDS >= deadline )); do
  api_id="$("${compose[@]}" ps -q api)"
  if [[ -n "$api_id" ]]; then
    health="$(docker inspect --format '{{if .State.Health}}{{.State.Health.Status}}{{else}}{{.State.Status}}{{end}}' "$api_id" 2>/dev/null || true)"
    [[ "$health" == "healthy" ]] && break
    if [[ "$health" == "unhealthy" || "$health" == "exited" || "$health" == "dead" ]]; then
      echo "API did not become healthy (state: $health). The pre-upgrade backup is retained at $BACKUP_DIR." >&2
      echo "Worker and web were not restarted. Review API logs and restore from the backup if required." >&2
      "${compose[@]}" logs --tail 100 api >&2 || true
      exit 1
    fi
  fi
  sleep 2
done
if [[ "$health" != "healthy" ]]; then
  echo "API health gate timed out after ${HEALTH_TIMEOUT_SECONDS}s. The pre-upgrade backup is retained at $BACKUP_DIR." >&2
  "${compose[@]}" logs --tail 100 api >&2 || true
  exit 1
fi

echo "API is healthy. Updating worker..."
if [[ "$UPDATE_SOURCE" == "published" ]]; then
  "${compose[@]}" up -d --no-deps --no-build worker
else
  "${compose[@]}" up -d --no-deps --build worker
fi

wait_ready() {
  local service="$1"
  local end=$((SECONDS + 60))
  local id="" state="" health="" stable_since=""
  until (( SECONDS >= end )); do
    id="$("${compose[@]}" ps -q "$service")"
    if [[ -n "$id" ]]; then
      state="$(docker inspect --format '{{.State.Status}}' "$id" 2>/dev/null || true)"
      health="$(docker inspect --format '{{if .State.Health}}{{.State.Health.Status}}{{else}}none{{end}}' "$id" 2>/dev/null || true)"
      if [[ "$state" == "running" && ( "$health" == "healthy" || "$health" == "none" ) ]]; then
        if [[ "$service" == "worker" ]]; then
          stable_since="${stable_since:-$SECONDS}"
          (( SECONDS - stable_since >= 20 )) && return 0
        else
          return 0
        fi
      else
        stable_since=""
      fi
      if [[ "$state" == "exited" || "$state" == "dead" ]]; then
        echo "$service did not remain running (state: $state). Review its logs; the backup is retained at $BACKUP_DIR." >&2
        "${compose[@]}" logs --tail 100 "$service" >&2 || true
        return 1
      fi
      if [[ "$health" == "unhealthy" ]]; then
        echo "$service failed its container health check. Review its logs; the backup is retained at $BACKUP_DIR." >&2
        "${compose[@]}" logs --tail 100 "$service" >&2 || true
        return 1
      fi
    fi
    sleep 2
  done
  echo "$service did not become ready within 60s (container state: ${state:-unknown}, health: ${health:-unknown}). The backup is retained at $BACKUP_DIR." >&2
  "${compose[@]}" logs --tail 100 "$service" >&2 || true
  return 1
}

wait_ready worker
echo "Worker remained ready. Updating web..."
if [[ "$UPDATE_SOURCE" == "published" ]]; then
  "${compose[@]}" up -d --no-deps --no-build web
else
  "${compose[@]}" up -d --no-deps --build web
fi
wait_ready web

echo "Upgrade applied. Current service state:"
"${compose[@]}" ps
echo "Keep the backup outside this host before relying on it for disaster recovery: $BACKUP_DIR"
