# Arcten all-in-one (single box)

Runs the **whole stack on one machine**: the control plane from
[`deploy/docker/compose.yml`](../docker/compose.yml) (API, worker, web, PostgreSQL,
Redis, Traefik shared ingress) **plus** a node agent enrolled against it.

| Script | Platform | Use for |
|---|---|---|
| `deploy-linux.sh` | Ubuntu 22.04/24.04, Debian 12 (others: install Docker first; untested) | Small production, labs, single-host setups |
| `deploy-windows.ps1` | Windows 10 2004+/11 via WSL2 + Docker Desktop | **Development, testing and small setups only** |

For a multi-host production install follow [docs/installation.md](../../docs/installation.md).

## Linux

```bash
# Local/dev mode (http://localhost:3000, no domain, no TLS):
sudo bash deploy/all-in-one/deploy-linux.sh

# Production mode (HTTPS via the built-in ingress; DNS for the domain must point here):
sudo bash deploy/all-in-one/deploy-linux.sh --domain arcten.example.com --email ops@example.com

# Straight from GitHub onto /opt/arcten:
curl -fsSL https://raw.githubusercontent.com/AnchorlightDev/Lodestar/main/deploy/all-in-one/deploy-linux.sh -o deploy-linux.sh
sudo bash deploy-linux.sh --domain arcten.example.com --email ops@example.com --ref main
```

What it does:

1. Checks root/OS; installs `curl git openssl jq` and Docker Engine + compose plugin (Docker's apt repo) if missing.
2. Uses the checkout it runs from, otherwise clones/updates `/opt/arcten` (`--ref`, `--dir`).
3. Creates `deploy/docker/.env` with strong random `POSTGRES_PASSWORD` / `ARCTEN_MASTER_KEY` on first run. On re-runs it only **appends missing keys** — existing secrets and edits are never overwritten. Back up `ARCTEN_MASTER_KEY`.
4. First run: `docker compose up -d --build`. Later runs: [`upgrade-control-plane.sh`](../docker/upgrade-control-plane.sh) (pre-upgrade backup + health gates).
5. Waits for `/api/v1/health`, then prints the `/setup` URL and the one-time `lsb_` setup token.
6. Installs the node agent with [`deploy/linux/install-agent.sh`](../linux/install-agent.sh) against `http://127.0.0.1:3000`.
7. Optionally installs `arcten-updater.timer` / `arcten-backup.timer`.

Options: `--domain`, `--email`, `--gateway`, `--public-ip`, `--ref`, `--dir`, `--enroll-token`,
`--api-token`, `--node-name`, `--skip-agent`, `--with-updater`, `--with-backups`,
`--non-interactive`, `--help`. Log: `/var/log/arcten-install.log`.

### Enrolling the local node

Creating the first administrator is deliberately a browser step (the `lsb_` token
cannot mint enrolment tokens). So the agent is enrolled in one of these ways, in order:

1. `--enroll-token lse_...` — from **Nodes → Add node**.
2. `--api-token <token>` (or `ARCTEN_TOKEN`) — a platform-admin API token (e.g. from
   `arcten login`); the script calls `POST /api/v1/nodes/enrollment-tokens` itself.
3. Interactive prompt: finish `/setup` in the browser, create a token under
   **Nodes → Add node**, paste it.
4. `--non-interactive` with none of the above: the agent is skipped; re-run later with `--enroll-token`.

Once enrolled, re-runs just update the agent (its identity in `/var/lib/arcten-agent` is kept).

### Updater and backups

- `--with-updater` installs the units and enables the timer once `/etc/arcten/updater.token`
  and `/etc/arcten/updater.env` exist (see [docs/platform-updates.md](../../docs/platform-updates.md)).
  Needs an HTTPS panel URL and `/opt/arcten`.
- `--with-backups` copies `backup.env.example` to `/etc/arcten/backup.env` and enables the timer
  once you replace the placeholder age recipient.

## Windows

From an elevated PowerShell in the checkout:

```powershell
.\deploy\all-in-one\deploy-windows.ps1                       # local mode
.\deploy\all-in-one\deploy-windows.ps1 -EnrollToken "lse_..." # after creating the admin
```

It runs [`deploy/windows/install-agent.ps1`](../windows/install-agent.ps1) for WSL2/Docker
Desktop/systemd, copies the repo into the distro at `/opt/arcten` (Linux filesystem, not
`/mnt/c`; `.env` there is preserved), and runs `deploy-linux.sh` inside it. Parameters:
`-Domain`, `-Email`, `-Ref`, `-EnrollToken`, `-ApiToken`, `-SkipAgent`, `-NonInteractive`, `-Distro`.
If it exits asking for a reboot or Docker Desktop setup, do that and **re-run with the same
parameters**. The panel is at <http://localhost:3000> on Windows.

## Ports

| Port | Bound | Purpose |
|---|---|---|
| 80, 443 | 0.0.0.0 | Traefik shared ingress (panel hostname + service domains, ACME) |
| 3000 | 127.0.0.1 | Panel (web, proxies `/api`) for local access |
| 8443 | 0.0.0.0 | Agent gateway (mutual TLS) |
| 25565–25665 | node | Minecraft servers, if used |

Change binds in `deploy/docker/.env` (`ARCTEN_*_BIND`).

## Updating

Re-run the same command (optionally with `--ref`). Secrets stay; the control plane is
backed up and upgraded with health gates; the agent is refreshed.

## Uninstall

```bash
sudo systemctl disable --now arcten-agent arcten-updater.timer arcten-backup.timer 2>/dev/null
sudo rm -rf /opt/arcten-agent /var/lib/arcten-agent /etc/systemd/system/arcten-agent.service
cd /opt/arcten && sudo docker compose -f deploy/docker/compose.yml --env-file deploy/docker/.env down
# Destroys all data (database, ingress certificates):
sudo docker compose -f deploy/docker/compose.yml --env-file deploy/docker/.env down -v && sudo rm -rf /opt/arcten /etc/arcten
```

On Windows: `wsl --unregister Ubuntu-24.04` removes the distro and everything in it.

## Caveats

- In local mode the API runs with `ARCTEN_ENV=development` and non-secure cookies; use `--domain` for anything reachable from the internet.
- Mode is decided on the first run; `.env` is not rewritten later. Edit `ARCTEN_PUBLIC_URL`/`ARCTEN_ENV`/`ARCTEN_COOKIE_SECURE` by hand to switch.
- In production mode the local agent dials `<domain>:8443`; if your router lacks NAT hairpinning, pass `--gateway 127.0.0.1:8443` on first run.
- The host and its ingress are one failure domain.
