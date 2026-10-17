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
    --setenv=PROXY="$PROXY" --setenv=DIR="$DIR" \
    bash -c "bash '$DIR/install.sh' >> '$LOG' 2>&1"
  echo "Installing in the background. Safe to disconnect; watch again with: sudo tail -f $LOG"
  echo "-----"
  exec tail -n +1 -f "$LOG"
fi

step(){ echo; echo "==> $*"; }
trap 'echo; echo "!!! INSTALL FAILED (line $LINENO). Paste the last 40 lines of this log."' ERR
cd "$DIR"
C="docker compose -f deploy/docker/compose.yml --env-file deploy/docker/.env"
# Stamp the build with the checked-out commit (shown in the panel footer).
ARCTEN_COMMIT="$(git -c safe.directory="$DIR" -C "$DIR" rev-parse --short=12 HEAD 2>/dev/null || true)"
export ARCTEN_COMMIT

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

step "Clearing stale build state"
docker builder prune -af >/dev/null 2>&1 || true

for s in api worker web; do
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

echo
echo "=============================================================="
echo " Arcten is up."
echo " Open:  https://$DOMAIN/setup"
echo " Token: ${T:-<not found — run: cd $DIR && sudo $C logs api | grep lsb_>}"
echo " Nodes connect to $GATEWAY_HOST:8443 (forward TCP 8443; DNS-only record)."
echo "=============================================================="
echo "ARCTEN-INSTALL-DONE"
