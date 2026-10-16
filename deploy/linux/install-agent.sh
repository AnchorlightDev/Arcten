#!/usr/bin/env bash
# Arcten Agent installer for Linux (systemd).
#
#   curl -fsSL https://<panel>/api/v1/agent/install.sh | sudo LODESTAR_URL=https://<panel> LODESTAR_ENROLL_TOKEN=lse_… bash
#
# What it does:
#   1. Checks Node.js 22+ and Docker.
#   2. Creates the system user `lodestar-agent` (member of the docker group).
#   3. Downloads the agent bundle from your control plane and verifies its SHA-256.
#   4. Enrolls this node with the one-time token (the private key never leaves this machine).
#   5. Installs and starts the `lodestar-agent` systemd service.
#
# Options (environment):
#   LODESTAR_URL            Panel URL (required)
#   LODESTAR_ENROLL_TOKEN   One-time enrollment token (required unless already enrolled)
#   LODESTAR_GATEWAY        Override the gateway host:port returned by the control plane
#   LODESTAR_NO_SYSTEMD=1   Install and enroll only; don't create the service
#   LODESTAR_PREFIX         Install directory (default /opt/lodestar-agent)
#   LODESTAR_STATE          State directory (default /var/lib/lodestar-agent)
#
# Uninstall:  sudo systemctl disable --now lodestar-agent && sudo rm -rf /opt/lodestar-agent /etc/systemd/system/lodestar-agent.service
#             (then remove /var/lib/lodestar-agent and revoke the node in Arcten)
set -euo pipefail

URL="${LODESTAR_URL:-}"
TOKEN="${LODESTAR_ENROLL_TOKEN:-}"
PREFIX="${LODESTAR_PREFIX:-/opt/lodestar-agent}"
STATE="${LODESTAR_STATE:-/var/lib/lodestar-agent}"
SVC_USER="lodestar-agent"

say()  { printf '\033[1;34m==>\033[0m %s\n' "$*"; }
warn() { printf '\033[1;33mWarning:\033[0m %s\n' "$*" >&2; }
die()  { printf '\033[1;31mError:\033[0m %s\n' "$*" >&2; exit 1; }

[ "$(id -u)" -eq 0 ] || die "Run as root (sudo)."
[ -n "$URL" ] || die "Set LODESTAR_URL to your Arcten panel URL."
URL="${URL%/}"
[ "$(uname -s)" = "Linux" ] || die "The Arcten Agent currently supports Linux hosts only."

# 1. Prerequisites
command -v node >/dev/null 2>&1 || die "Node.js 22 or newer is required (https://nodejs.org/en/download)."
NODE_MAJOR="$(node -p 'process.versions.node.split(".")[0]')"
[ "$NODE_MAJOR" -ge 22 ] || die "Node.js 22 or newer is required (found $(node -v))."
NODE_BIN="$(command -v node)"
if ! command -v docker >/dev/null 2>&1; then
  warn "Docker isn't installed. The node will enroll but report its runtime as unavailable."
fi

# 2. Service user. NOTE: docker group membership is root-equivalent on this host.
if ! id "$SVC_USER" >/dev/null 2>&1; then
  say "Creating system user $SVC_USER"
  useradd --system --home-dir "$STATE" --shell /usr/sbin/nologin "$SVC_USER"
fi
getent group docker >/dev/null 2>&1 && usermod -aG docker "$SVC_USER"

# 3. Download and verify
say "Downloading agent from $URL"
TMP="$(mktemp -d)"; trap 'rm -rf "$TMP"' EXIT
for f in lodestar-agent.mjs agent.proto lodestar-agent-launcher.sh; do
  curl -fsSL -D "$TMP/$f.headers" -o "$TMP/$f" "$URL/api/v1/agent/download/$f" || die "Couldn't download $f from $URL"
  want="$(awk 'tolower($1)=="x-lodestar-sha256:" {print $2}' "$TMP/$f.headers" | tr -d '\r')"
  got="$(sha256sum "$TMP/$f" | awk '{print $1}')"
  [ -n "$want" ] && [ "$want" = "$got" ] || die "Checksum mismatch for $f (expected $want, got $got)."
done
install -d -m 0755 "$PREFIX"
install -m 0755 "$TMP/lodestar-agent.mjs" "$PREFIX/lodestar-agent.mjs"
install -m 0644 "$TMP/agent.proto" "$PREFIX/agent.proto"
# The launcher is never replaced by auto-updates, so it can always roll a bad release back.
install -m 0755 "$TMP/lodestar-agent-launcher.sh" "$PREFIX/lodestar-agent-launcher"
cat > /usr/local/bin/lodestar-agent <<EOF
#!/bin/sh
exec "$NODE_BIN" "$PREFIX/lodestar-agent.mjs" "\$@" --state-dir "$STATE"
EOF
chmod 0755 /usr/local/bin/lodestar-agent
ln -sfn /usr/local/bin/lodestar-agent /usr/local/bin/arcten-agent

# 4. Enroll
install -d -m 0700 -o "$SVC_USER" -g "$SVC_USER" "$STATE"
if [ -f "$STATE/node.json" ] && [ -z "$TOKEN" ]; then
  say "Already enrolled; keeping the existing identity"
else
  [ -n "$TOKEN" ] || die "Set LODESTAR_ENROLL_TOKEN (generate one in Arcten → Nodes → Add node)."
  say "Enrolling this node"
  GW_ARGS=()
  [ -n "${LODESTAR_GATEWAY:-}" ] && GW_ARGS=(--gateway "$LODESTAR_GATEWAY")
  sudo -u "$SVC_USER" "$NODE_BIN" "$PREFIX/lodestar-agent.mjs" enroll --url "$URL" --token "$TOKEN" --state-dir "$STATE" "${GW_ARGS[@]}" \
    || die "Enrollment failed. Tokens are single-use and expire after an hour; create a new one if needed."
fi

# 5. Service
if [ "${LODESTAR_NO_SYSTEMD:-0}" = "1" ]; then
  say "Skipping systemd (LODESTAR_NO_SYSTEMD=1). Start manually with: arcten-agent run"
  exit 0
fi
command -v systemctl >/dev/null 2>&1 || die "systemd not found. Re-run with LODESTAR_NO_SYSTEMD=1 and supervise 'arcten-agent run' yourself."
cat > /etc/systemd/system/lodestar-agent.service <<EOF
[Unit]
Description=Arcten Agent
Documentation=$URL
After=network-online.target docker.service
Wants=network-online.target

[Service]
Type=simple
User=$SVC_USER
Group=$SVC_USER
SupplementaryGroups=docker
# Runs the auto-updated version from \$STATE/releases/current when there is one; exit 75 = restart into a new version.
ExecStart=$PREFIX/lodestar-agent-launcher $NODE_BIN $PREFIX $STATE
Restart=on-failure
RestartSec=5
# Exit code 3 = credentials revoked / node removed: don't restart-loop, re-enroll instead.
RestartPreventExitStatus=3
# Hardening. Workloads run in Docker, not under this unit, so they keep running if the agent stops.
NoNewPrivileges=true
ProtectSystem=strict
ProtectHome=true
ReadWritePaths=$STATE
PrivateTmp=true
ProtectKernelTunables=true
ProtectKernelModules=true
ProtectControlGroups=true
RestrictSUIDSGID=true
LockPersonality=true

[Install]
WantedBy=multi-user.target
EOF
systemctl daemon-reload
systemctl enable --now lodestar-agent
sleep 2
systemctl --no-pager --lines=5 status lodestar-agent || true
say "Done. This node should appear as online in Arcten within a few seconds."
