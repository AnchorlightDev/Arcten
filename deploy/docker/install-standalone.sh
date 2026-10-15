#!/usr/bin/env bash
# Install the Lodestar control plane on a clean host, with Caddy for HTTPS on 80/443.
# Usage: sudo DOMAIN=lodestar.example.com bash install-standalone.sh   (run from anywhere; code in $DIR)
set -euo pipefail
DOMAIN="${DOMAIN:?set DOMAIN=lodestar.your.domain}"
case "$DOMAIN" in *example.com|*yourdomain*) echo "Use your real domain"; exit 1;; esac
DIR="${DIR:-/opt/lodestar}"
GATEWAY_HOST="${GATEWAY_HOST:-$DOMAIN}"   # must be DNS-only (not proxied/tunnelled): agents use mTLS on 8443
PROXY="${PROXY:-caddy}"                   # caddy | none (e.g. Cloudflare Tunnel -> http://localhost:3100)
PORTS="3100|8443"; [ "$PROXY" = caddy ] && PORTS="80|443|$PORTS"
cd "$DIR"
command -v docker >/dev/null || { echo "docker missing"; exit 1; }
ss -ltn | grep -qE ":($PORTS)\\b" && { echo "Port in use:"; ss -ltnp | grep -E ":($PORTS)\\b"; exit 1; }

ENV=deploy/docker/.env
if [ ! -f "$ENV" ]; then
  cat > "$ENV" <<EOV
POSTGRES_PASSWORD=$(openssl rand -base64 32 | tr -d '/+=')
LODESTAR_PUBLIC_URL=https://$DOMAIN
LODESTAR_ENV=production
LODESTAR_COOKIE_SECURE=true
LODESTAR_WEB_BIND=127.0.0.1:3100
LODESTAR_MASTER_KEY=$(openssl rand -base64 32)
LODESTAR_AGENT_GATEWAY_ADDRESS=$GATEWAY_HOST:8443
LODESTAR_GATEWAY_BIND=0.0.0.0:8443
EOV
  chmod 600 "$ENV"
  echo ">>> Created $ENV — copy LODESTAR_MASTER_KEY into your password manager now."
fi

if [ "$PROXY" = caddy ]; then
if ! command -v caddy >/dev/null; then
  apt-get update -q && apt-get install -yq debian-keyring debian-archive-keyring apt-transport-https curl gpg
  curl -1sLf https://dl.cloudsmith.io/public/caddy/stable/gpg.key | gpg --dearmor --yes -o /usr/share/keyrings/caddy-stable-archive-keyring.gpg
  curl -1sLf https://dl.cloudsmith.io/public/caddy/stable/debian.deb.txt > /etc/apt/sources.list.d/caddy-stable.list
  apt-get update -q && apt-get install -yq caddy
fi
printf '%s {\n  reverse_proxy 127.0.0.1:3100\n}\n' "$DOMAIN" > /etc/caddy/Caddyfile
systemctl enable --now caddy && systemctl reload caddy
fi

docker compose -f deploy/docker/compose.yml --env-file "$ENV" up -d --build
echo "Waiting for setup token..."
for i in $(seq 1 60); do
  T=$(docker compose -f deploy/docker/compose.yml logs api 2>/dev/null | grep -o 'lsb_[A-Za-z0-9_-]*' | tail -1 || true)
  [ -n "$T" ] && break; sleep 5
done
docker compose -f deploy/docker/compose.yml ps
echo; echo "Open https://$DOMAIN/setup  token: ${T:-<not found — check: docker compose -f $DIR/deploy/docker/compose.yml logs api>}"
[ "$PROXY" = caddy ] && echo "NAT: forward TCP 80, 443 to this host."
echo "NAT: forward TCP 8443 to this host; $GATEWAY_HOST must be a DNS-only record."
