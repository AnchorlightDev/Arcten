#!/usr/bin/env bash
# Gives an Arcten node storage that can enforce disk limits. Arcten only places apps on such nodes.
#
#   sudo bash prepare-node-storage.sh
#
# For a node whose own disk isn't XFS with project quotas, such as Ubuntu inside WSL2.
# Run it after enrolling the node. It:
#   1. Installs the XFS tools, and Docker Engine if it isn't there yet.
#   2. Creates two XFS disk images and mounts them at /var/lib/docker and /var/lib/arcten-agent.
#   3. Runs the panel's agent installer again, which keeps the node's identity.
#   4. Checks that the limits work.
#
# What was in those two folders is kept beside them, ending in .before-xfs.
# Docker Desktop can't enforce limits. Turn off its WSL integration for this distro first.
# Containers in Docker Desktop aren't moved or changed.
#
# Options (environment):
#   DOCKER_GB   Largest size of the Docker disk (default 40). Images, containers and databases
#   STATE_GB    Largest size of the agent disk (default 20). Persistent app data and game worlds
set -euo pipefail

DOCKER_GB="${DOCKER_GB:-40}"
STATE_GB="${STATE_GB:-20}"
DOCKER_DIR=/var/lib/docker
STATE_DIR=/var/lib/arcten-agent
IMAGES=/var/lib/arcten-disks

say() { printf '\033[1;34m==>\033[0m %s\n' "$*"; }
die() { printf '\033[1;31mError:\033[0m %s\n' "$*" >&2; exit 1; }

# Docker can mount its own folder onto itself. That isn't a separate disk.
is_own_folder() {
  [ "$(findmnt -no FSROOT "$1" | tail -1)" = "$1" ] && [ "$(stat -c %d "$1")" = "$(stat -c %d "$(dirname "$1")")" ]
}

# 1. Check everything before changing anything.
[ "$(id -u)" -eq 0 ] || die "Run as root (sudo)."
[[ "$DOCKER_GB" =~ ^[1-9][0-9]*$ && "$STATE_GB" =~ ^[1-9][0-9]*$ ]] || die "DOCKER_GB and STATE_GB must be whole numbers."
[ "$(ps -p 1 -o comm=)" = "systemd" ] || die "systemd isn't running."
command -v apt-get >/dev/null 2>&1 || die "This script supports Ubuntu and Debian only."
[ -f "$STATE_DIR/node.json" ] || die "This machine isn't enrolled in Arcten yet. Add it under Nodes, Add node first."
grep -qw xfs /proc/filesystems || modprobe xfs 2>/dev/null || die "This kernel doesn't support XFS."
# Check this first: Docker Desktop also mounts something at /var/lib/docker.
if [ -L /var/run/docker.sock ] || docker info --format '{{.OperatingSystem}}' 2>/dev/null | grep -qi 'docker desktop'; then
  die "This distro still uses Docker Desktop. In Docker Desktop, open Settings, Resources, WSL integration, turn this distro off, apply, and run this again."
fi
for dir in "$DOCKER_DIR" "$STATE_DIR"; do
  if mountpoint -q "$dir" && ! is_own_folder "$dir"; then
    die "$dir is already a separate disk. Nothing was changed."
  fi
  [ ! -e "$dir.before-xfs" ] || die "$dir.before-xfs already exists, from an earlier run. Nothing was changed."
done
[ ! -e "$IMAGES" ] || die "$IMAGES already exists, from an earlier run. Nothing was changed."
if grep -qs '"data-root"' /etc/docker/daemon.json; then
  die "Docker here already keeps its data in another folder (data-root in /etc/docker/daemon.json). Nothing was changed."
fi
# Look at the folder too, because Docker may be stopped.
if [ -n "$(docker ps -aq 2>/dev/null || true)" ] || [ -n "$(ls -A "$DOCKER_DIR/containers" 2>/dev/null || true)" ]; then
  docker ps -a --format '  {{.Names}}  ({{.Image}}, {{.Status}})' >&2 2>/dev/null || true
  die "Docker on this machine already has containers. Move or remove them first. Nothing was changed."
fi
# Disk images grow as they fill, so the real disk needs room for their full size.
real_disk=/var/lib
[ ! -d /mnt/c/Windows ] || real_disk=/mnt/c
free_gb=$(( $(df --output=avail -k "$real_disk" | tail -1) / 1024 / 1024 ))
need_gb=$(( DOCKER_GB + STATE_GB + 10 ))
[ "$free_gb" -ge "$need_gb" ] || die "Only $free_gb GB is free on the real disk, and $need_gb GB is needed. Choose smaller sizes, for example: DOCKER_GB=25 STATE_GB=10"

# 2. Packages. Docker mustn't start before its disk is mounted.
say "Installing what is missing: Docker Engine and XFS tools"
export DEBIAN_FRONTEND=noninteractive
apt-get update -qq
apt-get install -y -qq xfsprogs jq curl ca-certificates sudo >/dev/null
panel="$(jq -r '.controlPlaneUrl // empty' "$STATE_DIR/node.json")"
[ -n "$panel" ] || die "Couldn't read the panel address from $STATE_DIR/node.json."
mkdir -p /etc/docker
[ -s /etc/docker/daemon.json ] || echo '{}' > /etc/docker/daemon.json
daemon="$(jq '. + {"storage-driver": "overlay2", "features": ((.features // {}) + {"containerd-snapshotter": false})}' /etc/docker/daemon.json)"
printf '%s\n' "$daemon" > /etc/docker/daemon.json
systemctl mask --runtime docker.service docker.socket >/dev/null 2>&1
trap 'systemctl unmask --runtime docker.service docker.socket >/dev/null 2>&1 || true' EXIT
# Keep an engine that is already installed: Docker's own packages conflict with Ubuntu's.
command -v dockerd >/dev/null 2>&1 || apt-get install -y -qq docker.io >/dev/null
docker buildx version >/dev/null 2>&1 || apt-get install -y -qq docker-buildx >/dev/null 2>&1 \
  || apt-get install -y -qq docker-buildx-plugin >/dev/null

# 3. Disks
say "Creating the disks: up to $DOCKER_GB GB for Docker and $STATE_GB GB for app data"
systemctl stop arcten-agent arcten-volume-quota.service arcten-volume-quota.socket 2>/dev/null || true
systemctl stop docker.socket docker.service 2>/dev/null || true
for dir in "$DOCKER_DIR" "$STATE_DIR"; do
  if mountpoint -q "$dir"; then umount "$dir"; fi
done
install -d -m 0700 "$IMAGES"
add_disk() { # name, size in GB, folder
  local image="$IMAGES/$1.img" dir="$3"
  truncate -s "${2}G" "$image"
  mkfs.xfs -q "$image"
  [ ! -e "$dir" ] || mv "$dir" "$dir.before-xfs"
  mkdir -p "$dir"
  printf '%s %s xfs loop,prjquota,nofail 0 0\n' "$image" "$dir" >> /etc/fstab
  mount "$dir"
}
add_disk docker "$DOCKER_GB" "$DOCKER_DIR"
add_disk agent "$STATE_GB" "$STATE_DIR"
cp -a "$STATE_DIR.before-xfs/." "$STATE_DIR/"
chown --reference="$STATE_DIR.before-xfs" "$STATE_DIR"
chmod --reference="$STATE_DIR.before-xfs" "$STATE_DIR"
# If a disk doesn't mount, stay stopped instead of writing to the folder underneath it.
for unit in docker:$DOCKER_DIR arcten-agent:$STATE_DIR arcten-volume-quota:$STATE_DIR; do
  mkdir -p "/etc/systemd/system/${unit%%:*}.service.d"
  printf '[Unit]\nRequiresMountsFor=%s\n' "${unit#*:}" > "/etc/systemd/system/${unit%%:*}.service.d/arcten-storage.conf"
done
systemctl unmask --runtime docker.service docker.socket >/dev/null 2>&1
systemctl daemon-reload
systemctl enable docker >/dev/null 2>&1
systemctl restart docker

# 4. The installer finds the new Docker folder and gives the limit helper access to it.
say "Updating the agent from $panel"
curl -fsSL "$panel/api/v1/agent/install.sh" -o /tmp/arcten-install-agent.sh
ARCTEN_URL="$panel" bash /tmp/arcten-install-agent.sh
rm -f /tmp/arcten-install-agent.sh

# 5. Check
say "Checking the limits"
docker info --format 'Docker {{.ServerVersion}}, {{.Driver}} in {{.DockerRootDir}}'
status="$(curl -fsS --max-time 20 --unix-socket /run/arcten-volume-quota.sock -X POST -d '{}' http://helper/v1/status)"
[ "$(jq -r '.supported and .databaseVolumeQuotaSupported' <<<"$status")" = "true" ] || die "The limit helper reports a problem: $status"
say "Done. This node can now enforce disk limits, so Arcten can place apps on it."
