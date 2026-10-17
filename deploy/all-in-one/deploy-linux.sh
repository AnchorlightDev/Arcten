#!/usr/bin/env bash
# Arcten "whole stack" on ONE Linux host: control plane (API, worker, web,
# PostgreSQL, Redis, shared ingress via deploy/docker/compose.yml) plus a node
# agent on the same machine.
#
#   sudo bash deploy/all-in-one/deploy-linux.sh --domain arcten.example.com --email ops@example.com
#   sudo bash deploy/all-in-one/deploy-linux.sh            # local/dev mode: http://localhost:3000
#
# Idempotent: re-run it to update. Existing secrets in deploy/docker/.env are
# never overwritten; missing keys are appended. See deploy/all-in-one/README.md.
# Env: ARCTEN_NO_PULL=1 deploys /opt/arcten as-is (used by deploy-windows.ps1).
set -Eeuo pipefail
umask 022

REPO_URL="${ARCTEN_REPO_URL:-https://github.com/AnchorlightDev/Lodestar}"
DIR="${ARCTEN_DIR:-/opt/arcten}"
LOG=/var/log/arcten-install.log
DOMAIN="" EMAIL="" REF="" ENROLL_TOKEN="${ARCTEN_ENROLL_TOKEN:-}" API_TOKEN="${ARCTEN_TOKEN:-}"
NODE_NAME="${ARCTEN_NODE_NAME:-$(hostname -s 2>/dev/null | tr '[:upper:]_' '[:lower:]-' || echo local)}"
GATEWAY="" PUBLIC_IP="" SKIP_AGENT=0 NON_INTERACTIVE=0 WITH_UPDATER=0 WITH_BACKUPS=0 USE_CHECKOUT=0

usage() {
  cat <<'EOF'
Usage: sudo bash deploy-linux.sh [options]

  --domain HOST         Panel hostname (DNS A record -> this host). Enables production
                        mode with HTTPS via the built-in Traefik ingress. Omit for a
                        local/dev install served at http://localhost:3000.
  --email ADDR          ACME (Let's Encrypt) contact email. Required with --domain.
  --gateway HOST:PORT   Agent gateway address nodes dial (default: <domain>:8443,
                        or 127.0.0.1:8443 in local mode).
  --public-ip IP        Public IPv4 of this host (default: auto-detected).
  --ref REF             Git branch/tag/commit to deploy (default: current / main).
  --dir PATH            Checkout location (default /opt/arcten). If the script is run
                        from inside a checkout and --dir is not given, that checkout is used.
  --enroll-token TOKEN  One-time node enrolment token (lse_...) for the local agent.
  --api-token TOKEN     Platform-admin API token (from `arcten login`); used to create
                        the enrolment token automatically. Also read from ARCTEN_TOKEN.
  --node-name NAME      Node name when creating an enrolment token (default: hostname).
  --skip-agent          Install the control plane only.
  --with-updater        Install/enable arcten-updater.timer (needs /etc/arcten/updater.{env,token}).
  --with-backups        Install/enable arcten-backup.timer (needs /etc/arcten/backup.env).
  --non-interactive     Never prompt; skip steps that need missing input.
  -h, --help            Show this help.
EOF
}

die()  { printf 'ERROR: %s\n' "$*" >&2; exit 1; }
need_arg() { [[ $# -ge 2 && -n "$2" ]] || die "$1 needs a value"; }
while [[ $# -gt 0 ]]; do
  case "$1" in
    --domain) need_arg "$@"; DOMAIN="$2"; shift 2 ;;
    --email) need_arg "$@"; EMAIL="$2"; shift 2 ;;
    --gateway) need_arg "$@"; GATEWAY="$2"; shift 2 ;;
    --public-ip) need_arg "$@"; PUBLIC_IP="$2"; shift 2 ;;
    --ref) need_arg "$@"; REF="$2"; shift 2 ;;
    --dir) need_arg "$@"; DIR="$2"; USE_CHECKOUT=2; shift 2 ;;
    --enroll-token) need_arg "$@"; ENROLL_TOKEN="$2"; shift 2 ;;
    --api-token) need_arg "$@"; API_TOKEN="$2"; shift 2 ;;
    --node-name) need_arg "$@"; NODE_NAME="$2"; shift 2 ;;
    --skip-agent) SKIP_AGENT=1; shift ;;
    --with-updater) WITH_UPDATER=1; shift ;;
    --with-backups) WITH_BACKUPS=1; shift ;;
    --non-interactive) NON_INTERACTIVE=1; shift ;;
    -h|--help) usage; exit 0 ;;
    *) usage >&2; die "Unknown option: $1" ;;
  esac
done

[[ "$(id -u)" -eq 0 ]] || die "Run as root: sudo bash $0 ..."
[[ "$(uname -s)" == Linux ]] || die "Linux only. On Windows use deploy/all-in-one/deploy-windows.ps1."
[[ -n "$DOMAIN" && -z "$EMAIL" ]] && die "--email is required with --domain (used for Let's Encrypt)."
case "$DOMAIN" in *example.com|*yourdomain*) die "Use your real domain." ;; esac
[[ -z "$ENROLL_TOKEN" || "$ENROLL_TOKEN" =~ ^lse_[A-Za-z0-9_-]+$ ]] || die "--enroll-token should look like lse_..."

mkdir -p "$(dirname "$LOG")"; touch "$LOG"; chmod 600 "$LOG"
exec > >(tee -a "$LOG") 2>&1
echo; echo "===== Arcten all-in-one deploy $(date -Is) ====="
trap 'echo; echo "!!! Deploy failed at line $LINENO. Full log: $LOG" >&2' ERR

step() { printf '\n\033[1;34m==>\033[0m %s\n' "$*"; }
warn() { printf '\033[1;33mWarning:\033[0m %s\n' "$*" >&2; }
ask()  { local v=""; [[ $NON_INTERACTIVE -eq 1 || ! -r /dev/tty ]] && { printf ''; return; }; read -r -p "$1" v </dev/tty || true; printf '%s' "$v"; }

# ---------------------------------------------------------------- 1. OS checks
step "Checking the host"
# shellcheck disable=SC1091
. /etc/os-release 2>/dev/null || true
case "${ID:-}" in
  ubuntu|debian) echo "Detected ${PRETTY_NAME:-$ID}." ;;
  *) warn "${PRETTY_NAME:-unknown OS} is not tested. Ubuntu 22.04/24.04 and Debian 12 are supported; install Docker yourself first on other distros." ;;
esac
command -v systemctl >/dev/null || die "systemd is required (the node agent installs as a service)."
if command -v apt-get >/dev/null; then
  export DEBIAN_FRONTEND=noninteractive
  missing=()
  for c in curl git openssl jq flock ss; do command -v "$c" >/dev/null || missing+=("$c"); done
  if ((${#missing[@]})); then
    apt-get update -q
    apt-get install -yq ca-certificates curl git openssl jq util-linux iproute2
  fi
fi
for c in curl git openssl jq flock ss; do command -v "$c" >/dev/null || die "$c is required."; done

# ---------------------------------------------------------------- 2. Docker
step "Docker Engine + compose plugin"
if ! command -v docker >/dev/null; then
  [[ "${ID:-}" == ubuntu || "${ID:-}" == debian ]] || die "Install Docker Engine for your distro, then re-run."
  install -m 0755 -d /etc/apt/keyrings
  curl -fsSL "https://download.docker.com/linux/$ID/gpg" -o /etc/apt/keyrings/docker.asc
  chmod a+r /etc/apt/keyrings/docker.asc
  echo "deb [arch=$(dpkg --print-architecture) signed-by=/etc/apt/keyrings/docker.asc] https://download.docker.com/linux/$ID ${VERSION_CODENAME:?} stable" \
    > /etc/apt/sources.list.d/docker.list
  apt-get update -q
  apt-get install -yq docker-ce docker-ce-cli containerd.io docker-buildx-plugin docker-compose-plugin
fi
if ! docker compose version >/dev/null 2>&1; then
  { command -v apt-get >/dev/null && apt-get install -yq docker-compose-plugin; } || die "Install the Docker compose plugin."
fi
systemctl enable --now docker >/dev/null 2>&1 || true
docker info >/dev/null 2>&1 || die "Docker is installed but not running (try: systemctl start docker)."
echo "$(docker --version); $(docker compose version)"

# ---------------------------------------------------------------- 3. Source
step "Arcten source"
SCRIPT_REPO="$(cd -- "$(dirname -- "${BASH_SOURCE[0]}")/../.." 2>/dev/null && pwd || true)"
if [[ $USE_CHECKOUT -ne 2 && -n "$SCRIPT_REPO" && -f "$SCRIPT_REPO/deploy/docker/compose.yml" ]]; then
  DIR="$SCRIPT_REPO"
  echo "Using the checkout this script runs from: $DIR"
fi
if [[ -d "$DIR/.git" ]]; then
  if [[ -n "$REF" ]]; then
    { git -C "$DIR" diff --quiet && git -C "$DIR" diff --cached --quiet; } || die "$DIR has uncommitted changes; commit/stash them or drop --ref."
    git -C "$DIR" fetch --tags origin
    git -C "$DIR" checkout "$REF"
    git -C "$DIR" symbolic-ref -q HEAD >/dev/null && git -C "$DIR" pull --ff-only origin "$REF"
  elif [[ "$DIR" == /opt/arcten && "${ARCTEN_NO_PULL:-0}" != 1 ]] && git -C "$DIR" symbolic-ref -q HEAD >/dev/null; then
    git -C "$DIR" pull --ff-only || warn "Couldn't fast-forward $DIR; deploying what is checked out."
  fi
elif [[ -f "$DIR/deploy/docker/compose.yml" ]]; then
  echo "$DIR is not a git checkout; deploying files as they are."
else
  git clone "$REPO_URL" "$DIR"
  [[ -n "$REF" ]] && git -C "$DIR" checkout "$REF"
fi
cd "$DIR"
echo "Deploying $(git rev-parse --short HEAD 2>/dev/null || echo 'working tree') from $DIR"

# ---------------------------------------------------------------- 4. .env
step "Configuration (deploy/docker/.env)"
ENV_FILE="$DIR/deploy/docker/.env"
detect_ip() { curl -fsS4 --max-time 5 https://api.ipify.org 2>/dev/null || ip -4 route get 1.1.1.1 2>/dev/null | awk '{for(i=1;i<NF;i++) if($i=="src"){print $(i+1); exit}}'; }
[[ -n "$PUBLIC_IP" ]] || PUBLIC_IP="$(detect_ip || true)"
[[ -n "$PUBLIC_IP" ]] || PUBLIC_IP=127.0.0.1
if [[ -n "$DOMAIN" ]]; then
  MODE=production; PANEL_PUBLIC="https://$DOMAIN"; COOKIE=true; GATEWAY="${GATEWAY:-$DOMAIN:8443}"
else
  MODE=development; PANEL_PUBLIC="http://localhost:3000"; COOKIE=false; GATEWAY="${GATEWAY:-127.0.0.1:8443}"
  EMAIL="${EMAIL:-admin@localhost.invalid}"
fi
[[ -f "$ENV_FILE" ]] || { install -m 600 /dev/null "$ENV_FILE"; echo "Creating $ENV_FILE"; NEW_ENV=1; }
chmod 600 "$ENV_FILE"
# set_default KEY VALUE: append only if KEY is absent, so secrets and edits survive re-runs.
set_default() { grep -qE "^$1=" "$ENV_FILE" || printf '%s=%s\n' "$1" "$2" >> "$ENV_FILE"; }
set_default POSTGRES_PASSWORD "$(openssl rand -base64 32 | tr -d '/+=')"
set_default ARCTEN_MASTER_KEY "$(openssl rand -base64 32)"
set_default ARCTEN_ENV "$MODE"
set_default ARCTEN_PUBLIC_URL "$PANEL_PUBLIC"
set_default ARCTEN_COOKIE_SECURE "$COOKIE"
set_default ARCTEN_WEB_BIND 127.0.0.1:3000
set_default ARCTEN_INGRESS_ACME_EMAIL "$EMAIL"
set_default ARCTEN_SHARED_INGRESS_IP "$PUBLIC_IP"
set_default ARCTEN_INGRESS_SOURCE_IP "$PUBLIC_IP"
set_default ARCTEN_INGRESS_HTTP_BIND 0.0.0.0:80
set_default ARCTEN_INGRESS_HTTPS_BIND 0.0.0.0:443
set_default ARCTEN_AGENT_GATEWAY_ADDRESS "$GATEWAY"
set_default ARCTEN_GATEWAY_BIND 0.0.0.0:8443
envval() { sed -n "s/^$1=//p" "$ENV_FILE" | tail -n1 | sed 's/[[:space:]]*#.*$//; s/[[:space:]]*$//'; }
PANEL_PUBLIC="$(envval ARCTEN_PUBLIC_URL)"
WEB_BIND="$(envval ARCTEN_WEB_BIND)"; LOCAL_URL="http://127.0.0.1:${WEB_BIND##*:}"
[[ "${NEW_ENV:-0}" == 1 ]] && echo ">>> New secrets generated. Copy ARCTEN_MASTER_KEY from $ENV_FILE into your password manager now."
if [[ -n "$DOMAIN" && "$(envval ARCTEN_PUBLIC_URL)" != "https://$DOMAIN" ]]; then
  warn "$ENV_FILE already has ARCTEN_PUBLIC_URL=$(envval ARCTEN_PUBLIC_URL); it was left unchanged. Edit it by hand to switch domain."
fi

# ---------------------------------------------------------------- 5. Control plane
compose=(docker compose -f "$DIR/deploy/docker/compose.yml" --env-file "$ENV_FILE")
"${compose[@]}" config --quiet
api_running() { [[ -n "$("${compose[@]}" ps -q api 2>/dev/null)" ]]; }
if api_running; then
  step "Updating the running control plane (backup + health-gated upgrade)"
  ARCTEN_ENV_FILE="$ENV_FILE" bash "$DIR/deploy/docker/upgrade-control-plane.sh"
  "${compose[@]}" up -d   # converge anything else (ingress, config changes)
else
  step "Starting the control plane (first build takes several minutes)"
  for p in 80 443 3000 8443; do
    if ss -ltnH "sport = :$p" | grep -q .; then ss -ltnp "sport = :$p"; die "Port $p is already in use. Free it or change the *_BIND values in $ENV_FILE."; fi
  done
  "${compose[@]}" up -d --build
fi

step "Waiting for $LOCAL_URL/api/v1/health"
ok=0
for _ in $(seq 1 90); do
  if curl -fsS --max-time 5 "$LOCAL_URL/api/v1/health" >/dev/null 2>&1; then ok=1; break; fi
  sleep 5
done
[[ $ok -eq 1 ]] || { "${compose[@]}" ps; die "The panel did not become healthy. Check: docker compose -f $DIR/deploy/docker/compose.yml logs api web"; }
"${compose[@]}" ps
echo "Control plane is healthy."

BOOT="$("${compose[@]}" logs --no-color api 2>/dev/null | grep -o 'lsb_[A-Za-z0-9_-]*' | tail -n1 || true)"
SETUP_DONE=0
if [[ -n "$BOOT" ]]; then
  cat <<EOF

  ------------------------------------------------------------------
   FIRST-RUN SETUP: create the Platform Owner account
     URL:   $PANEL_PUBLIC/setup
     Token: $BOOT
   (one-time; restarting the API issues a new token)
  ------------------------------------------------------------------
EOF
else
  SETUP_DONE=1
  echo "No setup token in the API logs: an administrator already exists. Sign in at $PANEL_PUBLIC"
fi

# ---------------------------------------------------------------- 6. Local node agent
if [[ $SKIP_AGENT -eq 1 ]]; then
  echo "Skipping the node agent (--skip-agent)."
elif [[ -f /var/lib/arcten-agent/node.json && -z "$ENROLL_TOKEN" ]]; then
  step "Updating the node agent (already enrolled)"
  ARCTEN_URL="$LOCAL_URL" bash "$DIR/deploy/linux/install-agent.sh"
else
  step "Node agent on this machine"
  if [[ -z "$ENROLL_TOKEN" && -n "$API_TOKEN" ]]; then
    echo "Creating an enrolment token for node '$NODE_NAME' with the supplied API token..."
    body="$(jq -nc --arg n "$NODE_NAME" '{name:$n, roles:["general"]}')"
    resp="$(curl -fsS --max-time 20 -H "Authorization: Bearer $API_TOKEN" -H 'Content-Type: application/json' \
              --data "$body" "$LOCAL_URL/api/v1/nodes/enrollment-tokens" || true)"
    ENROLL_TOKEN="$(jq -r '.token // empty' <<<"$resp" 2>/dev/null || true)"
    [[ -n "$ENROLL_TOKEN" ]] || warn "Couldn't create an enrolment token (needs a platform-admin token; the node name may already exist). Response: ${resp:-none}"
  fi
  if [[ -z "$ENROLL_TOKEN" ]]; then
    [[ $SETUP_DONE -eq 0 ]] && echo "First finish the setup above in your browser."
    echo "Then in the panel open Nodes -> Add node, name it (e.g. '$NODE_NAME'), and copy the lse_ token."
    ENROLL_TOKEN="$(ask 'Paste the enrolment token (or press Enter to skip): ')"
  fi
  if [[ -n "$ENROLL_TOKEN" ]]; then
    [[ "$ENROLL_TOKEN" =~ ^lse_[A-Za-z0-9_-]+$ ]] || die "That doesn't look like an enrolment token (lse_...)."
    gw_env=()
    [[ -z "$DOMAIN" ]] && gw_env=(ARCTEN_GATEWAY="$GATEWAY")
    env ARCTEN_URL="$LOCAL_URL" ARCTEN_ENROLL_TOKEN="$ENROLL_TOKEN" "${gw_env[@]}" bash "$DIR/deploy/linux/install-agent.sh"
    echo "Node agent installed. It should show as connected under Nodes."
  else
    echo "Agent skipped. Later run: sudo bash $0 --enroll-token lse_..."
  fi
fi

# ---------------------------------------------------------------- 7. Timers
ensure_service_user() {
  id arcten >/dev/null 2>&1 || useradd --system --home-dir "$DIR" --shell /usr/sbin/nologin arcten
  usermod -aG docker arcten
  install -d -m 0750 -o root -g arcten /etc/arcten
}
if [[ $WITH_UPDATER -eq 1 ]]; then
  step "Host updater timer"
  ensure_service_user
  install -m 0644 "$DIR/deploy/docker/arcten-updater.service" "$DIR/deploy/docker/arcten-updater.timer" /etc/systemd/system/
  systemctl daemon-reload
  if [[ "$DIR" != /opt/arcten ]]; then
    warn "The updater units assume /opt/arcten; see docs/platform-updates.md to adapt them for $DIR."
  elif [[ -s /etc/arcten/updater.env && -s /etc/arcten/updater.token ]]; then
    chown -R arcten:arcten "$DIR"
    systemctl enable --now arcten-updater.timer && echo "arcten-updater.timer enabled."
  else
    echo "Create an updater token in the panel, then put it in /etc/arcten/updater.token and"
    echo "ARCTEN_UPDATER_API_URL=$PANEL_PUBLIC in /etc/arcten/updater.env (root:arcten 0640), and re-run with --with-updater."
    echo "See docs/platform-updates.md. (Note: the updater requires an HTTPS panel URL.)"
  fi
fi
if [[ $WITH_BACKUPS -eq 1 ]]; then
  step "Backup timer"
  ensure_service_user
  install -m 0644 "$DIR/deploy/docker/arcten-backup.service" "$DIR/deploy/docker/arcten-backup.timer" /etc/systemd/system/
  systemctl daemon-reload
  if [[ ! -f /etc/arcten/backup.env ]]; then
    install -m 0640 -o root -g arcten "$DIR/deploy/docker/backup.env.example" /etc/arcten/backup.env
    sed -i "s#^ARCTEN_ENV_FILE=.*#ARCTEN_ENV_FILE=$ENV_FILE#" /etc/arcten/backup.env
  fi
  if grep -q 'age1replace-with-your-recipient' /etc/arcten/backup.env; then
    echo "Edit /etc/arcten/backup.env (age recipient, rclone remote), then re-run with --with-backups."
  else
    chgrp arcten "$ENV_FILE"; chmod 640 "$ENV_FILE"
    systemctl enable --now arcten-backup.timer && echo "arcten-backup.timer enabled."
  fi
fi

step "Done"
echo "Panel:   $PANEL_PUBLIC   (on this host: $LOCAL_URL)"
echo "Gateway: $(envval ARCTEN_AGENT_GATEWAY_ADDRESS)  (agents, mutual TLS)"
[[ -n "$DOMAIN" ]] && echo "Open TCP 80, 443 and 8443 to this host; $DOMAIN must resolve here (DNS-only, not proxied)."
echo "Log:     $LOG"
echo "Re-run this script any time to update."
