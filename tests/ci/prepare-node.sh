#!/usr/bin/env bash
# Gives a throwaway CI machine the storage a real Arcten node has, so tests can run real workloads:
# Docker on XFS with project quotas, the volume quota helper, and the image scanner.
# It moves Docker's data folder, so never run it on a machine you want to keep.
#
# Usage: sudo tests/ci/prepare-node.sh <user the tests run as>
# Afterwards, agent state belongs in /srv/arcten-ci/state.
set -euo pipefail

[ "${CI:-}" = "true" ] || { echo "This script is only for throwaway CI machines." >&2; exit 1; }
[ "$(id -u)" -eq 0 ] || { echo "Run as root." >&2; exit 1; }
TEST_USER="${1:?user the tests run as}"
REPO="$(cd "$(dirname "$0")/../.." && pwd)"
ROOT=/srv/arcten-ci
STATE="$ROOT/state"
NODE_BIN="$(command -v node)"
TMP="$(mktemp -d)"; trap 'rm -rf "$TMP"' EXIT
die() { echo "$*" >&2; exit 1; }

apt-get update -qq
apt-get install -y -qq xfsprogs jq >/dev/null

# Docker's data and the agent's state share one XFS disk image with project quotas.
truncate -s 200G /srv/arcten-ci.img
mkfs.xfs -q /srv/arcten-ci.img
mkdir -p "$ROOT"
mount -o loop,prjquota /srv/arcten-ci.img "$ROOT"
install -d -m 0755 -o "$TEST_USER" "$STATE"

systemctl stop docker.socket docker.service
mkdir -p /etc/docker
[ -s /etc/docker/daemon.json ] || echo '{}' > /etc/docker/daemon.json
jq --arg root "$ROOT/docker" '. + {"data-root": $root, "storage-driver": "overlay2", "features": ((.features // {}) + {"containerd-snapshotter": false})}' \
  /etc/docker/daemon.json > "$TMP/daemon.json"
install -m 0644 "$TMP/daemon.json" /etc/docker/daemon.json
systemctl start docker.service
docker info --format 'Docker {{.ServerVersion}}: {{.Driver}} in {{.DockerRootDir}}'

# The same helper the node installer sets up, reachable by the test user.
touch /etc/projects /etc/projid
install -d -m 0700 /var/lib/arcten-volume-quota
install -D -m 0755 "$REPO/deploy/linux/arcten-volume-quota-helper.mjs" /opt/arcten-ci/arcten-volume-quota-helper.mjs
cat > /etc/systemd/system/arcten-volume-quota.socket <<UNIT
[Socket]
ListenStream=/run/arcten-volume-quota.sock
SocketUser=$TEST_USER
SocketMode=0600
UNIT
cat > /etc/systemd/system/arcten-volume-quota.service <<UNIT
[Service]
ExecStart=$NODE_BIN /opt/arcten-ci/arcten-volume-quota-helper.mjs
Environment=ARCTEN_AGENT_STATE=$STATE
Environment=ARCTEN_DOCKER_ROOT=$ROOT/docker
UNIT
systemctl daemon-reload
systemctl start arcten-volume-quota.socket
STATUS="$(curl -fsS --unix-socket /run/arcten-volume-quota.sock -X POST -d '{}' http://helper/v1/status)"
echo "Quota helper: $STATUS"
[ "$(jq -r '.supported and .databaseVolumeQuotaSupported' <<<"$STATUS")" = "true" ] || die "Quotas aren't available."

# Install the scanner exactly as the node installer does, so there's one pinned version.
sed -n '/^TRIVY_VERSION=/,/^install .*\/trivy$/p' "$REPO/deploy/linux/install-agent.sh" > "$TMP/trivy.sh"
grep -q '/usr/local/bin/trivy' "$TMP/trivy.sh" || die "Couldn't find the Trivy steps in install-agent.sh."
. "$TMP/trivy.sh"
trivy --version | head -1
