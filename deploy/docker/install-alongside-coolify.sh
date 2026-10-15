#!/usr/bin/env bash
# Install the Lodestar control plane on a host that already runs Coolify.
# Coolify's Traefik keeps 80/443 and routes the Lodestar domain to the panel.
# Usage: sudo DOMAIN=lodestar.example.com ./install-alongside-coolify.sh
set -euo pipefail
DOMAIN="${DOMAIN:?set DOMAIN=lodestar.your.domain}"
DIR="${DIR:-/opt/lodestar}"
REPO="${REPO:-https://github.com/AnchorlightDev/Lodestar.git}"
DYN=/data/coolify/proxy/dynamic

command -v docker >/dev/null || { echo "docker missing"; exit 1; }
[ -d "$DYN" ] || { echo "Coolify proxy dir $DYN not found"; exit 1; }
ss -ltn | grep -qE ':(3100|8443)\b' && { echo "Port 3100 or 8443 already in use:"; ss -ltnp | grep -E ':(3100|8443)\b'; exit 1; }

if [ -d "$DIR/.git" ]; then git -C "$DIR" pull --ff-only
elif [ -f "$DIR/package.json" ]; then echo "Using existing copy in $DIR"
else git clone "$REPO" "$DIR"; fi
cd "$DIR"

# Panel binds to the docker0 gateway so Coolify's Traefik (host.docker.internal) can reach it,
# without exposing it on the public interface.
GW=$(docker network inspect bridge -f '{{(index .IPAM.Config 0).Gateway}}')
ENV=deploy/docker/.env
if [ ! -f "$ENV" ]; then
  cat > "$ENV" <<EOV
POSTGRES_PASSWORD=$(openssl rand -base64 32 | tr -d '/+=')
LODESTAR_PUBLIC_URL=https://$DOMAIN
LODESTAR_ENV=production
LODESTAR_COOKIE_SECURE=true
LODESTAR_WEB_BIND=$GW:3100
LODESTAR_MASTER_KEY=$(openssl rand -base64 32)
LODESTAR_AGENT_GATEWAY_ADDRESS=$DOMAIN:8443
LODESTAR_GATEWAY_BIND=0.0.0.0:8443
EOV
  chmod 600 "$ENV"
  echo ">>> Created $ENV — copy LODESTAR_MASTER_KEY into your password manager now."
fi

cat > "$DYN/lodestar.yaml" <<EOT
http:
  routers:
    lodestar-http:
      rule: Host(\`$DOMAIN\`)
      entryPoints: [http]
      middlewares: [lodestar-https]
      service: lodestar
    lodestar:
      rule: Host(\`$DOMAIN\`)
      entryPoints: [https]
      service: lodestar
      tls: { certResolver: letsencrypt }
  middlewares:
    lodestar-https:
      redirectScheme: { scheme: https }
  services:
    lodestar:
      loadBalancer:
        servers: [{ url: "http://host.docker.internal:3100" }]
EOT

docker compose -f deploy/docker/compose.yml --env-file "$ENV" up -d --build
echo "Waiting for setup token..."
for i in $(seq 1 60); do
  T=$(docker compose -f deploy/docker/compose.yml logs api 2>/dev/null | grep -o 'lsb_[A-Za-z0-9_-]*' | tail -1 || true)
  [ -n "$T" ] && break; sleep 5
done
docker compose -f deploy/docker/compose.yml ps
echo; echo "Open https://$DOMAIN/setup  token: ${T:-<not found yet — check: docker compose -f $DIR/deploy/docker/compose.yml logs api>}"
echo "Firewall: allow TCP 8443 (agent gateway)."
