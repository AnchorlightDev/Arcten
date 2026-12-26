#!/usr/bin/env bash
# Arcten control plane — one-shot installer.
#   sudo bash install.sh
# Runs in the background (survives SSH drops), logs to /var/log/arcten-install.log,
# and shows progress. Re-run any time; it keeps your existing .env/keys.
# Override defaults with env vars: DOMAIN, GATEWAY_HOST, PROXY (none|caddy), DIR.
set -euo pipefail
DOMAIN="${DOMAIN:-panel.anchorlight.dev}"
GATEWAY_HOST="${GATEWAY_HOST:-gateway.anchorlight.dev}"
PROXY="${PROXY:-none}"
DIR="${DIR:-$(cd "$(dirname "$0")" && pwd)}"
LOG=/var/log/arcten-install.log
[ "$(id -u)" = 0 ] || { echo "Run with sudo"; exit 1; }

# Re-launch detached so a dropped SSH session doesn't kill the build.
if [ -z "${ARCTEN_DETACHED:-}" ]; then
  systemctl reset-failed arcten-install 2>/dev/null || true
  systemctl stop arcten-install 2>/dev/null || true
  : > "$LOG"
  systemd-run --unit=arcten-install --collect \
    --setenv=ARCTEN_DETACHED=1 --setenv=DOMAIN="$DOMAIN" --setenv=GATEWAY_HOST="$GATEWAY_HOST" \
    --setenv=PROXY="$PROXY" --setenv=DIR="$DIR" --setenv=ARCTEN_CLEAN_BUILD="${ARCTEN_CLEAN_BUILD:-}" \
    bash -c "bash '$DIR/install.sh' >> '$LOG' 2>&1"
  echo "Installing in the background. Safe to disconnect; watch again with: sudo tail -f $LOG"
  echo "-----"
  exec tail -n +1 -f "$LOG"
fi

step(){ echo; echo "==> $*"; }
trap 'echo; echo "!!! INSTALL FAILED (line $LINENO). Paste the last 40 lines of this log."' ERR
cd "$DIR"
C="docker compose -f deploy/docker/compose.yml --env-file deploy/docker/.env"
# The checked-out commit, passed to the web container and shown in the panel footer.
ARCTEN_COMMIT="$(git -c safe.directory="$DIR" -C "$DIR" rev-parse --short=12 HEAD 2>/dev/null || true)"
export ARCTEN_COMMIT
# Agent version for automatic agent releases (bumps only when agent code changes).
ARCTEN_AGENT_VERSION="$(bash "$DIR/deploy/docker/agent-version.sh" "$DIR" 2>/dev/null || true)"
export ARCTEN_AGENT_VERSION

step "Checking prerequisites"
command -v docker >/dev/null || { echo "Installing Docker"; curl -fsSL https://get.docker.com | sh; }
docker compose version >/dev/null

step "Config"
ENV=deploy/docker/.env
if [ ! -f "$ENV" ]; then
  cat > "$ENV" <<EOV
POSTGRES_PASSWORD=$(openssl rand -base64 32 | tr -d '/+=')
ARCTEN_PUBLIC_URL=https://$DOMAIN
ARCTEN_ENV=production
ARCTEN_COOKIE_SECURE=true
ARCTEN_WEB_BIND=127.0.0.1:3100
ARCTEN_MASTER_KEY=$(openssl rand -base64 32)
ARCTEN_AGENT_GATEWAY_ADDRESS=$GATEWAY_HOST:8443
ARCTEN_GATEWAY_BIND=0.0.0.0:8443
EOV
  chmod 600 "$ENV"
  echo "Created $ENV — save ARCTEN_MASTER_KEY in your password manager (don't paste it anywhere)."
else
  echo "Keeping existing $ENV"
fi

if [ "$PROXY" = caddy ]; then
  step "Caddy (HTTPS on 80/443)"
  if ! command -v caddy >/dev/null; then
    apt-get update -q && apt-get install -yq debian-keyring debian-archive-keyring apt-transport-https curl gpg
    curl -1sLf https://dl.cloudsmith.io/public/caddy/stable/gpg.key | gpg --dearmor --yes -o /usr/share/keyrings/caddy-stable-archive-keyring.gpg
    curl -1sLf https://dl.cloudsmith.io/public/caddy/stable/debian.deb.txt > /etc/apt/sources.list.d/caddy-stable.list
    apt-get update -q && apt-get install -yq caddy
  fi
  printf '%s {\n  reverse_proxy 127.0.0.1:3100\n}\n' "$DOMAIN" > /etc/caddy/Caddyfile
  systemctl enable --now caddy && systemctl reload caddy
fi

# The build cache is kept so only changed apps are rebuilt. ARCTEN_CLEAN_BUILD=1 forces a full rebuild.
if [ "${ARCTEN_CLEAN_BUILD:-}" = 1 ]; then
  step "Clearing the build cache"
  docker builder prune -af >/dev/null 2>&1 || true
fi

for s in api worker web provider-runner mcp; do
  step "Building $s (several minutes the first time)"
  $C --progress=plain build "$s"
done

step "Starting"
$C up -d

step "Waiting for the API"
T=""
for i in $(seq 1 60); do
  T=$($C logs api 2>/dev/null | grep -o 'lsb_[A-Za-z0-9_-]*' | tail -1 || true)
  [ -n "$T" ] && break; sleep 5
done
$C ps

# Self-updates: install the host updater once so Platform updates in the panel can deploy new
# commits (backup, rebuild, health-gated swap). Re-runs keep the existing token and key.
if [ "${ARCTEN_SKIP_UPDATER:-}" != 1 ] && [ -d "$DIR/.git" ]; then
  step "Host updater"
  command -v jq >/dev/null || apt-get install -yq jq >/dev/null 2>&1 || true
  id arcten >/dev/null 2>&1 || useradd -r -m -d /var/lib/arcten -s /usr/sbin/nologin arcten
  usermod -aG docker arcten
  chown -R arcten:arcten "$DIR"
  install -d -o root -g arcten -m 0750 /etc/arcten
  if [ ! -s /etc/arcten/updater.token ]; then
    UPD_TOKEN="$(openssl rand -hex 32)"
    UPD_HASH="$(printf '%s' "$UPD_TOKEN" | sha256sum | cut -d' ' -f1)"
    PG="$($C ps -q postgres)"
    PGUSER_IN="$(docker exec "$PG" printenv POSTGRES_USER)"; PGDB_IN="$(docker exec "$PG" printenv POSTGRES_DB || echo "$PGUSER_IN")"
    docker exec -i "$PG" psql -v ON_ERROR_STOP=1 -U "$PGUSER_IN" -d "$PGDB_IN" -q >/dev/null <<SQL
INSERT INTO platform_settings (key, value) VALUES ('platform_updater', jsonb_build_object('tokenHash', '$UPD_HASH', 'lastSeenAt', NULL, 'host', NULL, 'createdAt', now()))
ON CONFLICT (key) DO UPDATE SET value = EXCLUDED.value, updated_at = now();
SQL
    printf '%s' "$UPD_TOKEN" > /etc/arcten/updater.token
    unset UPD_TOKEN
  fi
  if [ ! -s /etc/arcten/updater.env ]; then
    command -v age-keygen >/dev/null || { apt-get install -yq age >/dev/null 2>&1 || true; }
    RECIPIENT=""
    if command -v age-keygen >/dev/null; then
      [ -s /etc/arcten/backup-age.key ] || age-keygen -o /etc/arcten/backup-age.key 2>/dev/null
      chmod 600 /etc/arcten/backup-age.key
      RECIPIENT="$(age-keygen -y /etc/arcten/backup-age.key)"
    fi
    printf 'ARCTEN_UPDATER_API_URL=https://%s\nARCTEN_AGE_RECIPIENT=%s\n' "$DOMAIN" "$RECIPIENT" > /etc/arcten/updater.env
  fi
  chown root:arcten /etc/arcten/updater.token /etc/arcten/updater.env
  chmod 0640 /etc/arcten/updater.token /etc/arcten/updater.env
  # Agent release key: the host updater signs each automatic agent build with it so nodes update
  # themselves. It's generated here once, stays on this host (root:arcten, never inside the panel),
  # and its public half is added to the panel's trusted release keys.
  if [ ! -s /etc/arcten/agent-release.key ] && command -v jq >/dev/null; then
    API_IMG="$(docker inspect --format '{{.Image}}' "$($C ps -q api)")"
    KEYPAIR="$(docker run --rm --network none --entrypoint node "$API_IMG" --input-type=module \
      -e 'import { generateSigningKey } from "/app/dist/release-format.js"; process.stdout.write(JSON.stringify(generateSigningKey()))')"
    TRUSTED="$(jq -c --arg label "Host updater ($(hostname))" '{keyId, publicKeyPem, label: $label, addedAt: (now | todate)}' <<<"$KEYPAIR")"
    KEY_ID="$(jq -r .keyId <<<"$KEYPAIR")"
    PG="$($C ps -q postgres)"
    PGUSER_IN="$(docker exec "$PG" printenv POSTGRES_USER)"; PGDB_IN="$(docker exec "$PG" printenv POSTGRES_DB || echo "$PGUSER_IN")"
    docker exec -i "$PG" psql -v ON_ERROR_STOP=1 -v k="$TRUSTED" -v kid="$KEY_ID" -U "$PGUSER_IN" -d "$PGDB_IN" -q >/dev/null <<'SQL'
INSERT INTO platform_settings (key, value) VALUES ('updates', jsonb_build_object('trustedKeys', jsonb_build_array(:'k'::jsonb)))
ON CONFLICT (key) DO UPDATE
  SET value = jsonb_set(platform_settings.value, '{trustedKeys}', coalesce(platform_settings.value->'trustedKeys', '[]'::jsonb) || jsonb_build_array(:'k'::jsonb)), updated_at = now()
  WHERE NOT coalesce(platform_settings.value->'trustedKeys', '[]'::jsonb) @> jsonb_build_array(jsonb_build_object('keyId', :'kid'::text));
SQL
    (umask 077; jq -r .privateKeyPem <<<"$KEYPAIR" > /etc/arcten/agent-release.key)
    unset KEYPAIR
    chown root:arcten /etc/arcten/agent-release.key
    chmod 0640 /etc/arcten/agent-release.key
    echo "Created the agent release key (/etc/arcten/agent-release.key, key ID $KEY_ID) and trusted it in the panel."
    echo "Restart each node's agent once (re-run the agent installer) so it pins this key."
  fi
  install -m 0644 deploy/docker/arcten-updater.service deploy/docker/arcten-updater.timer /etc/systemd/system/
  systemctl daemon-reload
  systemctl enable --now arcten-updater.timer >/dev/null
  echo "Host updater enabled. Backup key: /etc/arcten/backup-age.key (copy it somewhere safe; it decrypts update backups)."
fi

# Publish the agent this build serves (when agent code changed) and roll it out to nodes.
if [ -s /etc/arcten/agent-release.key ] && [ -x "$(command -v jq)" ]; then
  step "Agent release"
  bash deploy/docker/publish-agent-release.sh --rollout || echo "Automatic agent release failed; the panel itself is up."
fi

echo
echo "=============================================================="
echo " Arcten is up."
echo " Open:  https://$DOMAIN/setup"
echo " Token: ${T:-<not found — run: cd $DIR && sudo $C logs api | grep lsb_>}"
echo " Nodes connect to $GATEWAY_HOST:8443 (forward TCP 8443; DNS-only record)."
echo "=============================================================="
echo "ARCTEN-INSTALL-DONE"
