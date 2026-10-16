# Production installation (control plane)

> This installs the **control plane** (panel, API with agent gateway, worker, Postgres, Redis). Then add hosting nodes (below).

> ⚠️ The Docker images and `compose.yml` have **not yet been built or booted in CI**. The build sandbox couldn't reach Docker Hub. The same build steps run and pass outside Docker (see the M0 report). Treat the first container install as a test.

## 1. Host

A Linux host (Ubuntu 24.04 or Debian 12) with Docker Engine and the Compose plugin, at least 2 vCPU and 2 GB RAM, and a DNS name such as `lodestar.example.com`.

## 2. Configure

```bash
git clone <repo> lodestar && cd lodestar
cp deploy/docker/.env.example deploy/docker/.env
# Set POSTGRES_PASSWORD, LODESTAR_PUBLIC_URL, LODESTAR_MASTER_KEY (openssl rand -base64 32)
# and LODESTAR_AGENT_GATEWAY_ADDRESS (e.g. lodestar.example.com:8443)
chmod 600 deploy/docker/.env
```

## 3. Start

```bash
docker compose -f deploy/docker/compose.yml --env-file deploy/docker/.env up -d --build
docker compose -f deploy/docker/compose.yml logs api | grep lsb_     # one-time setup token
```

## 4. TLS

The panel listens on `127.0.0.1:3000`. Put a TLS-terminating reverse proxy in front of it (Caddy, Traefik or nginx). Lodestar refuses to start in production without `LODESTAR_COOKIE_SECURE=true`, so the panel **must** be served over HTTPS. Example Caddyfile:

```
lodestar.example.com {
  reverse_proxy 127.0.0.1:3000
}
```

## 5. First administrator

Open `https://lodestar.example.com/setup`, paste the `lsb_` token, and create the Platform Owner and your organisation. The token works once.

## 6. Firewall

| Port | Who reaches it | Purpose |
|---|---|---|
| 443 (your reverse proxy) | People, and nodes during install/enroll | Panel and API |
| 8443 | **Nodes only** | Agent gateway (gRPC, mutual TLS). Nodes dial out; the control plane never connects to nodes. |

**On each node** that hosts web services, open **80 and 443** to the internet (the edge proxy; Let's Encrypt uses port 80 for HTTP-01 challenges). Web nodes also need the `git` and `docker` CLIs (with BuildKit) installed, and the edge image (`traefik:v3.3` by default) pullable.

**Minecraft nodes** need the game port range open to players (TCP 25565–25665 by default; set under Settings → Integrations), `tar` installed, and the Java images pullable (`eclipse-temurin:<version>-jre` by default). Server files and backups live under the agent's state directory; give it enough disk.

Restrict 8443 to your nodes' addresses where you can. Unauthenticated clients are rejected during the TLS handshake, but there's no reason to expose it widely.

## 7. Add nodes

In the panel: **Nodes → Add node**. Pick a name and roles, then run the generated command on the machine as root:

```bash
curl -fsSL https://lodestar.example.com/api/v1/agent/install.sh | sudo LODESTAR_URL=https://lodestar.example.com LODESTAR_ENROLL_TOKEN=lse_… bash
```

Requirements: Linux with systemd, Docker Engine, Node.js 22+. The installer:
- creates the `lodestar-agent` user and adds it to the `docker` group (**this is root-equivalent on that host**; see security.md);
- downloads the agent from your control plane and checks its SHA-256;
- generates the node's private key locally (it never leaves the machine), enrolls, and starts the `lodestar-agent` systemd unit.

Check with `systemctl status lodestar-agent` and `lodestar-agent status`. The node appears as **Online** within seconds.

To remove a node: **Revoke** (it disconnects and exits with code 3, so systemd won't restart-loop it), then **Remove**, then `systemctl disable --now lodestar-agent` on the host.

## Agent updates

Once a node runs under the launcher (installed by this script since 0.5.0), agent updates arrive automatically from Nodes → Agent updates. See [agent-updates.md](agent-updates.md). For nodes installed before 0.5.0, re-run this installer once.

## Upgrades

`git pull && docker compose … up -d --build`. Migrations apply automatically on API start. **Back up PostgreSQL first.** Down-migrations aren't run automatically.

## Control-plane backups

The control plane database and `LODESTAR_MASTER_KEY` still need an operator-managed backup. Minecraft server schedules are configured per server under its **Backups** tab; they keep scheduled archives on that server's node and do not protect against losing the node.

```bash
docker compose -f deploy/docker/compose.yml exec postgres pg_dump -U lodestar -Fc lodestar > lodestar-$(date +%F).dump
```

Also back up `LODESTAR_MASTER_KEY` separately (e.g. in your password manager). A database backup without it can't decrypt the CA, so every node would need re-enrolling.
