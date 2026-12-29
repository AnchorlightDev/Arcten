#!/usr/bin/env bash
# Arcten Agent installer for Linux (systemd).
#
#   curl -fsSL https://<panel>/api/v1/agent/install.sh | sudo ARCTEN_URL=https://<panel> ARCTEN_ENROLL_TOKEN=lse_… bash
#
# What it does:
#   1. Uses Node.js 22+ (installing a private, checksum-pinned runtime when needed) and checks Docker.
#   2. Creates the system user `arcten-agent` (member of the docker group).
#   3. Downloads the agent bundle from your control plane and verifies its SHA-256.
#   4. Enrolls this node with the one-time token (the private key never leaves this machine).
#   5. Installs and starts the `arcten-agent` systemd service.
#
# Options (environment):
#   ARCTEN_URL            Panel URL (required)
#   ARCTEN_ENROLL_TOKEN   One-time enrollment token (required unless already enrolled)
#   ARCTEN_GATEWAY        Override the gateway host:port returned by the control plane
#   ARCTEN_TUNNEL=1       Connect through the panel's own address instead of gateway port 8443, for nodes that
#                         can't reach the gateway. Also works on an enrolled node; 0 switches back to the gateway
#   ARCTEN_NO_SYSTEMD=1   Install and enroll only; don't create the service
#   ARCTEN_PREFIX         Install directory (default /opt/arcten-agent)
#   ARCTEN_STATE          State directory (default /var/lib/arcten-agent)
#
# Uninstall:  sudo systemctl disable --now arcten-agent && sudo rm -rf /opt/arcten-agent /etc/systemd/system/arcten-agent.service
#             (then remove /var/lib/arcten-agent and revoke the node in Arcten)
set -euo pipefail

URL="${ARCTEN_URL:-}"
TOKEN="${ARCTEN_ENROLL_TOKEN:-}"
PREFIX="${ARCTEN_PREFIX:-/opt/arcten-agent}"
STATE="${ARCTEN_STATE:-/var/lib/arcten-agent}"
TUNNEL="${ARCTEN_TUNNEL:-}"
SVC_USER="arcten-agent"

say()  { printf '\033[1;34m==>\033[0m %s\n' "$*"; }
warn() { printf '\033[1;33mWarning:\033[0m %s\n' "$*" >&2; }
die()  { printf '\033[1;31mError:\033[0m %s\n' "$*" >&2; exit 1; }

[ "$(id -u)" -eq 0 ] || die "Run as root (sudo)."
[ -n "$URL" ] || die "Set ARCTEN_URL to your Arcten panel URL."
URL="${URL%/}"
case "$TUNNEL" in ""|0|1) ;; *) die "ARCTEN_TUNNEL must be 1 (use the tunnel) or 0 (use the gateway)." ;; esac
[ "$(uname -s)" = "Linux" ] || die "The Arcten Agent currently supports Linux hosts only."
TMP="$(mktemp -d)"; trap 'rm -rf "$TMP"' EXIT

# 1. Prerequisites
# Prefer a supported system runtime, but don't require operators to manage Node.js
# on a hosting node. The fallback is private to this agent and verified against
# the upstream release checksum pinned in this installer.
NODE_BIN=""
if command -v node >/dev/null 2>&1; then
  NODE_MAJOR="$(node -p 'process.versions.node.split(".")[0]' 2>/dev/null || printf '0')"
  if [[ "$NODE_MAJOR" =~ ^[0-9]+$ ]] && [ "$NODE_MAJOR" -ge 22 ]; then
    NODE_BIN="$(command -v node)"
  else
    warn "System Node.js is older than 22; installing a private Node.js runtime for Arcten."
  fi
else
  say "No compatible system Node.js found; installing a private runtime for Arcten."
fi
if [ -z "$NODE_BIN" ]; then
  NODE_VERSION="22.23.3"
  NODE_BASE="https://nodejs.org/dist/v${NODE_VERSION}"
  case "$(uname -m)" in
    x86_64|amd64)
      NODE_ARCHIVE="node-v${NODE_VERSION}-linux-x64.tar.gz"
      NODE_SHA256="1084aa36196bba4c3a5e69a1ee388a6e4ff729dad09445fbcd434b28fe3c24af"
      ;;
    aarch64|arm64)
      NODE_ARCHIVE="node-v${NODE_VERSION}-linux-arm64.tar.gz"
      NODE_SHA256="5ced2d48d1d7198739b7f86804de0171aefb6823b684b12341d3321afc3cb0b2"
      ;;
    *) die "The bundled Node.js runtime currently supports x86_64 and ARM64 Linux hosts only." ;;
  esac
  NODE_RUNTIME="$PREFIX/runtime/node-v${NODE_VERSION}"
  if [ ! -x "$NODE_RUNTIME/bin/node" ]; then
    curl -fsSL -o "$TMP/$NODE_ARCHIVE" "$NODE_BASE/$NODE_ARCHIVE" || die "Couldn't download Node.js $NODE_VERSION."
    printf '%s  %s\n' "$NODE_SHA256" "$TMP/$NODE_ARCHIVE" | sha256sum -c - >/dev/null || die "Node.js archive verification failed."
    tar -xzf "$TMP/$NODE_ARCHIVE" -C "$TMP" || die "Couldn't unpack Node.js $NODE_VERSION."
    install -d -m 0755 "$NODE_RUNTIME"
    cp -a "$TMP/node-v${NODE_VERSION}-linux-"*/. "$NODE_RUNTIME/"
    rm -rf "$TMP/node-v${NODE_VERSION}-linux-"* "$TMP/$NODE_ARCHIVE"
  fi
  NODE_BIN="$NODE_RUNTIME/bin/node"
  [ -x "$NODE_BIN" ] || die "The private Node.js runtime wasn't installed correctly."
fi
if ! command -v docker >/dev/null 2>&1; then
  warn "Docker isn't installed. The node will enroll but report its runtime as unavailable."
fi

# Tools the agent uses: git fetches source for builds, xfs_quota enforces disk limits, buildx builds images.
# A missing one only matters for that kind of work, so a failed install is a warning.
PACKAGES_READY=0
install_package() {
  if command -v apt-get >/dev/null 2>&1; then
    [ "$PACKAGES_READY" = 1 ] || apt-get update -qq || return 1
    PACKAGES_READY=1
    DEBIAN_FRONTEND=noninteractive apt-get install -y -qq "$1" >/dev/null 2>&1
  elif command -v dnf >/dev/null 2>&1; then
    dnf install -y -q "$1" >/dev/null 2>&1
  else
    return 1
  fi
}
if ! command -v git >/dev/null 2>&1; then
  say "Installing git"
  install_package git || warn "Couldn't install git. Install it before deploying from a repository to this node."
fi
if ! command -v xfs_quota >/dev/null 2>&1; then
  say "Installing xfsprogs"
  install_package xfsprogs || warn "Couldn't install xfsprogs. Install it so this node can enforce disk limits."
fi
if command -v docker >/dev/null 2>&1 && ! docker buildx version >/dev/null 2>&1; then
  say "Installing Docker Buildx"
  # The first name comes from Docker's own packages, the second from Ubuntu's and Debian's.
  { install_package docker-buildx-plugin || install_package docker-buildx; } && docker buildx version >/dev/null 2>&1 \
    || warn "Couldn't install Docker Buildx. Install it before building apps on this node."
fi
DOCKER_ROOT=""
if command -v docker >/dev/null 2>&1; then
  DOCKER_ROOT="$(docker info --format '{{.DockerRootDir}}' 2>/dev/null || true)"
fi
# The helper sets XFS project IDs on directories under the agent state dir (Minecraft data,
# scheduled and service volumes), which needs write access to that tree under ProtectSystem=strict.
QUOTA_WRITE_PATHS="/etc/projects /etc/projid /var/lib/arcten-volume-quota $STATE"
if [[ "$DOCKER_ROOT" =~ ^[A-Za-z0-9_./-]+$ ]]; then
  QUOTA_WRITE_PATHS="$QUOTA_WRITE_PATHS $DOCKER_ROOT/volumes"
else
  DOCKER_ROOT=""
  warn "Docker's data root couldn't be verified; database volume quotas will remain unavailable until the installer is rerun while Docker is running."
fi

# Customer-supplied workload images are scanned before deployment. Pin Trivy
# and verify its immutable release checksum manifest before installing it.
TRIVY_VERSION="0.76.0"
TRIVY_CHECKSUMS_SHA256="761d7853500074a0c81b1ef2f05ccb07f05080937aab68f98e7f2902a565e945"
case "$(uname -m)" in
  x86_64|amd64) TRIVY_ARCH="Linux-64bit" ;;
  aarch64|arm64) TRIVY_ARCH="Linux-ARM64" ;;
  *) die "Image scanning currently supports x86_64 and ARM64 Linux nodes only." ;;
esac
TRIVY_ARCHIVE="trivy_${TRIVY_VERSION}_${TRIVY_ARCH}.tar.gz"
TRIVY_BASE="https://github.com/aquasecurity/trivy/releases/download/v${TRIVY_VERSION}"
curl -fsSL -o "$TMP/trivy-checksums.txt" "$TRIVY_BASE/trivy_${TRIVY_VERSION}_checksums.txt" || die "Couldn't download the pinned Trivy checksum manifest."
printf '%s  %s\n' "$TRIVY_CHECKSUMS_SHA256" "$TMP/trivy-checksums.txt" | sha256sum -c - >/dev/null || die "Trivy checksum manifest verification failed."
TRIVY_ARCHIVE_SHA256="$(awk -v name="$TRIVY_ARCHIVE" '$2 == name || $2 == "*" name {print $1}' "$TMP/trivy-checksums.txt")"
[[ "$TRIVY_ARCHIVE_SHA256" =~ ^[a-f0-9]{64}$ ]] || die "Pinned Trivy archive wasn't present in its verified checksum manifest."
curl -fsSL -o "$TMP/$TRIVY_ARCHIVE" "$TRIVY_BASE/$TRIVY_ARCHIVE" || die "Couldn't download Trivy $TRIVY_VERSION."
printf '%s  %s\n' "$TRIVY_ARCHIVE_SHA256" "$TMP/$TRIVY_ARCHIVE" | sha256sum -c - >/dev/null || die "Trivy archive verification failed."
tar -xzf "$TMP/$TRIVY_ARCHIVE" -C "$TMP" trivy || die "Couldn't unpack Trivy."
install -m 0755 "$TMP/trivy" /usr/local/bin/trivy
say "Installed verified Trivy $TRIVY_VERSION for workload image scanning"

# WireGuard changes host interfaces and routes. It remains disabled unless the
# operator explicitly opts in; the service then receives only CAP_NET_ADMIN.
WG_SERVICE_SETTINGS=""
if [ "${ARCTEN_AGENT_WIREGUARD:-0}" = "1" ]; then
  command -v wg >/dev/null 2>&1 || die "ARCTEN_AGENT_WIREGUARD=1 requires wireguard-tools (wg)."
  command -v ip >/dev/null 2>&1 || die "ARCTEN_AGENT_WIREGUARD=1 requires iproute2 (ip)."
  WG_ROUTING_ENV=""
  if [ "${ARCTEN_AGENT_WIREGUARD_WORKLOAD_ROUTING:-0}" = "1" ]; then
    command -v iptables >/dev/null 2>&1 || die "ARCTEN_AGENT_WIREGUARD_WORKLOAD_ROUTING=1 requires iptables."
    command -v sysctl >/dev/null 2>&1 || die "ARCTEN_AGENT_WIREGUARD_WORKLOAD_ROUTING=1 requires sysctl."
    WG_ROUTING_ENV="Environment=ARCTEN_AGENT_WIREGUARD_WORKLOAD_ROUTING=1
ReadWritePaths=/proc/sys/net/ipv4/ip_forward
"
  fi
  PROBE_IF="awp$$"
  ip link show dev "$PROBE_IF" >/dev/null 2>&1 && die "Temporary WireGuard probe interface $PROBE_IF already exists. Remove it and retry."
  ip link add dev "$PROBE_IF" type wireguard >/dev/null 2>&1 || die "The kernel WireGuard interface isn't available. Load the wireguard module and retry."
  ip link delete dev "$PROBE_IF" || die "Couldn't remove the temporary WireGuard capability probe interface."
  WG_SERVICE_SETTINGS="Environment=ARCTEN_AGENT_WIREGUARD=1
${WG_ROUTING_ENV}AmbientCapabilities=CAP_NET_ADMIN
CapabilityBoundingSet=CAP_NET_ADMIN"
elif [ "${ARCTEN_AGENT_WIREGUARD_WORKLOAD_ROUTING:-0}" = "1" ]; then
  die "ARCTEN_AGENT_WIREGUARD_WORKLOAD_ROUTING=1 requires ARCTEN_AGENT_WIREGUARD=1."
fi

# 2. Service user. NOTE: docker group membership is root-equivalent on this host.
if ! id "$SVC_USER" >/dev/null 2>&1; then
  say "Creating system user $SVC_USER"
  useradd --system --home-dir "$STATE" --shell /usr/sbin/nologin "$SVC_USER"
fi
getent group docker >/dev/null 2>&1 && usermod -aG docker "$SVC_USER"

# 3. Download and verify the Arcten agent
say "Downloading agent from $URL"
for f in arcten-agent.mjs agent.proto arcten-agent-launcher.sh arcten-volume-quota-helper.mjs; do
  curl -fsSL -D "$TMP/$f.headers" -o "$TMP/$f" "$URL/api/v1/agent/download/$f" || die "Couldn't download $f from $URL"
  want="$(awk 'tolower($1)=="x-arcten-sha256:" {print $2}' "$TMP/$f.headers" | tr -d '\r')"
  got="$(sha256sum "$TMP/$f" | awk '{print $1}')"
  [ -n "$want" ] && [ "$want" = "$got" ] || die "Checksum mismatch for $f (expected $want, got $got)."
done
install -d -m 0755 "$PREFIX"
install -m 0755 "$TMP/arcten-agent.mjs" "$PREFIX/arcten-agent.mjs"
install -m 0644 "$TMP/agent.proto" "$PREFIX/agent.proto"
# The launcher is never replaced by auto-updates, so it can always roll a bad release back.
install -m 0755 "$TMP/arcten-agent-launcher.sh" "$PREFIX/arcten-agent-launcher"
install -m 0755 "$TMP/arcten-volume-quota-helper.mjs" "$PREFIX/arcten-volume-quota-helper.mjs"
cat > /usr/local/bin/arcten-agent <<EOF
#!/bin/sh
exec "$NODE_BIN" "$PREFIX/arcten-agent.mjs" "\$@" --state-dir "$STATE"
EOF
chmod 0755 /usr/local/bin/arcten-agent

# 4. Enroll
install -d -m 0700 -o "$SVC_USER" -g "$SVC_USER" "$STATE"
if [ -f "$STATE/node.json" ] && [ -z "$TOKEN" ]; then
  say "Already enrolled; keeping the existing identity"
  # Leave the connection method alone unless ARCTEN_TUNNEL was given.
  if [ -n "$TUNNEL" ]; then
    sudo -u "$SVC_USER" "$NODE_BIN" -e '
      const fs = require("node:fs");
      const [file, tunnel] = process.argv.slice(1);
      const identity = JSON.parse(fs.readFileSync(file, "utf8"));
      if (tunnel === "1") identity.tunnel = true; else delete identity.tunnel;
      fs.writeFileSync(`${file}.tmp`, JSON.stringify(identity, null, 2), { mode: 0o600 });
      fs.renameSync(`${file}.tmp`, file);
    ' "$STATE/node.json" "$TUNNEL" || die "Couldn't update the connection method in $STATE/node.json."
    if [ "$TUNNEL" = "1" ]; then say "This node will connect through the panel (tunnel)"; else say "This node will connect to the gateway directly"; fi
  fi
else
  [ -n "$TOKEN" ] || die "Set ARCTEN_ENROLL_TOKEN (generate one in Arcten → Nodes → Add node)."
  say "Enrolling this node"
  ENROLL_ARGS=()
  [ -n "${ARCTEN_GATEWAY:-}" ] && ENROLL_ARGS+=(--gateway "$ARCTEN_GATEWAY")
  [ "$TUNNEL" = "1" ] && ENROLL_ARGS+=(--tunnel)
  sudo -u "$SVC_USER" "$NODE_BIN" "$PREFIX/arcten-agent.mjs" enroll --url "$URL" --token "$TOKEN" --state-dir "$STATE" "${ENROLL_ARGS[@]}" \
    || die "Enrollment failed. Tokens are single-use and expire after an hour; create a new one if needed."
fi

# 5. Service
if [ "${ARCTEN_NO_SYSTEMD:-0}" = "1" ]; then
  say "Skipping systemd (ARCTEN_NO_SYSTEMD=1). Start manually with: arcten-agent run"
  exit 0
fi
command -v systemctl >/dev/null 2>&1 || die "systemd not found. Re-run with ARCTEN_NO_SYSTEMD=1 and supervise 'arcten-agent run' yourself."
touch /etc/projects /etc/projid
install -d -m 0700 /var/lib/arcten-volume-quota
cat > /etc/systemd/system/arcten-volume-quota.socket <<EOF
[Unit]
Description=Arcten scheduled-volume quota helper socket

[Socket]
ListenStream=/run/arcten-volume-quota.sock
SocketUser=root
SocketGroup=$SVC_USER
SocketMode=0660
RemoveOnStop=true
Service=arcten-volume-quota.service

[Install]
WantedBy=sockets.target
EOF
cat > /etc/systemd/system/arcten-volume-quota.service <<EOF
[Unit]
Description=Arcten scheduled-volume XFS quota helper
After=local-fs.target

[Service]
Type=simple
ExecStart=$NODE_BIN $PREFIX/arcten-volume-quota-helper.mjs
Environment=ARCTEN_AGENT_STATE=$STATE
NoNewPrivileges=true
ProtectSystem=strict
ProtectHome=true
PrivateTmp=true
ProtectKernelTunables=true
ProtectKernelModules=true
ProtectControlGroups=true
RestrictSUIDSGID=true
LockPersonality=true
Environment=ARCTEN_DOCKER_ROOT=$DOCKER_ROOT
ReadWritePaths=$QUOTA_WRITE_PATHS
EOF
cat > /etc/systemd/system/arcten-agent.service <<EOF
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
ExecStart=$PREFIX/arcten-agent-launcher $NODE_BIN $PREFIX $STATE
Restart=on-failure
RestartSec=5
# Exit code 3 = credentials revoked / node removed: don't restart-loop, re-enroll instead.
RestartPreventExitStatus=3
# Hardening. Workloads run in Docker, not under this unit, so they keep running if the agent stops.
NoNewPrivileges=true
${WG_SERVICE_SETTINGS}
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
# A re-run installs freshly downloaded code: point the launcher back at it (an older auto-update
# under releases/current would otherwise keep winning) and restart, since `enable --now` leaves an
# already-running agent and quota helper on their old code.
rm -f "$STATE/releases/current"
systemctl enable arcten-volume-quota.socket arcten-agent
systemctl stop arcten-volume-quota.service 2>/dev/null || true
systemctl restart arcten-volume-quota.socket
systemctl restart arcten-agent
sleep 2
systemctl --no-pager --lines=5 status arcten-agent || true
say "Done. This node should appear as online in Arcten within a few seconds."
