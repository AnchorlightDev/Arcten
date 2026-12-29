# Production installation (control plane)

> **Single box?** To run the control plane and a node agent on one machine in one step, see [deploy/all-in-one](../deploy/all-in-one/README.md) (`deploy-linux.sh`, or `deploy-windows.ps1` for dev/test).

> This installs the **control plane** (panel, shared Traefik ingress, API with agent gateway, worker, Postgres, Redis). Then add hosting nodes (below).

> The API, worker, and web Docker images are built and vulnerability-scanned in CI. CI does not boot the complete Compose stack or verify real DNS, firewall, and ACME certificate issuance. Validate those deployment-specific pieces in a staging environment before relying on a production install.

## 1. Host

A Linux host (Ubuntu 24.04 or Debian 12) with Docker Engine and the Compose plugin, at least 2 vCPU and 2 GB RAM, and a DNS name such as `arcten.example.com`.

## 2. Configure

```bash
git clone <repo> arcten && cd arcten
cp deploy/docker/.env.example deploy/docker/.env
# Set POSTGRES_PASSWORD, ARCTEN_PUBLIC_URL, ARCTEN_MASTER_KEY (openssl rand -base64 32),
# ARCTEN_INGRESS_ACME_EMAIL, ARCTEN_SHARED_INGRESS_IP (public IPv4),
# ARCTEN_INGRESS_SOURCE_IP (control-plane egress IPv4), and ARCTEN_AGENT_GATEWAY_ADDRESS.
chmod 600 deploy/docker/.env
```

## 3. Start

```bash
docker compose -f deploy/docker/compose.yml --env-file deploy/docker/.env up -d --build
docker compose -f deploy/docker/compose.yml logs api | grep lsb_     # one-time setup token
```

## 4. Shared ingress and TLS

The compose stack's Traefik ingress listens on ports 80 and 443, serves the panel hostname from `ARCTEN_PUBLIC_URL`, and routes service domains to their current nodes. It issues HTTPS certificates using `ARCTEN_INGRESS_ACME_EMAIL`. Point the panel hostname and service domains at `ARCTEN_SHARED_INGRESS_IP`; Arcten can set service A records through Cloudflare from **DNS**. Keep this address stable. The ingress source IP is the public IPv4 address nodes see for connections from the control-plane host; set it separately if outbound traffic is NATed.

## 5. First administrator

Open `https://arcten.example.com/setup`, paste the `lsb_` token, and create the Platform Owner and your organisation. The token works once.

## 6. Firewall

| Port | Who reaches it | Purpose |
|---|---|---|
| 80/443 (shared ingress) | People | Panel and service domains; HTTP-01 certificate challenges use port 80 |
| 8443 | **Nodes only** | Agent gateway (gRPC, mutual TLS). Nodes dial out; the control plane never connects to nodes. |

**On each web node**, allow inbound TCP 80 only from `ARCTEN_INGRESS_SOURCE_IP` and block direct public access to node ports 80 and 443. The node edge proxy receives traffic from the shared ingress and routes it to the workload. Apply these firewall rules before marking **Nodes → Shared ingress fence** attested; Arcten will not fail over a service from an unattested node. Web nodes also need the `git` and `docker` CLIs installed and the configured edge image pullable.

**Minecraft nodes** need the game port range open to players (TCP 25565–25665 by default; set under Settings → Integrations), `tar` installed, and the Java images pullable (`eclipse-temurin:<version>-jre` by default). Server files and backups live under the agent's state directory; give it enough disk.

Restrict 8443 to your nodes' addresses where you can. Unauthenticated clients are rejected during the TLS handshake, but there's no reason to expose it widely.

The control-plane host and its shared ingress are a single ingress failure domain in this release. Workload cold failover does not recover from loss of that host.

## 7. Add nodes

In the panel: **Nodes → Add node**. Pick a name and roles, then run the generated command on the machine as root:

```bash
curl -fsSL https://arcten.example.com/api/v1/agent/install.sh | sudo ARCTEN_URL=https://arcten.example.com ARCTEN_ENROLL_TOKEN=lse_… bash
```

The installer adds `git`, `xfsprogs` and Docker Buildx if they are missing, but not Docker itself. Arcten downloads other images, such as the edge proxy, when a node first needs them, so the node needs outbound HTTPS.

If the machine can't reach the gateway on port 8443, add `ARCTEN_TUNNEL=1` after `sudo`. The node then connects through the panel's own address, over a WebSocket that your reverse proxy must allow.

WireGuard is an opt-in node-to-node overlay. Add `ARCTEN_AGENT_WIREGUARD=1` to the install environment on each participating node; the installer requires `wireguard-tools`, `iproute2`, and kernel WireGuard support and grants the agent service `CAP_NET_ADMIN`. The agent keeps its private key in its protected state directory and sends only the public key to the control plane. After every participating host is prepared, a platform administrator can run `arcten nodes wireguard reconcile` to allocate persistent addresses from `10.254.0.0/16` and queue a full-mesh peer configuration. Open UDP `51820` between the nodes before reconciling. Re-run reconciliation after adding, removing, or changing a node's reachable IP. Shared database servers created on a node after its overlay is configured bind their port to its WireGuard address, and database connection details use that address. Existing database servers keep their original bind address. To route Arcten workloads to peer nodes, also set `ARCTEN_AGENT_WIREGUARD_WORKLOAD_ROUTING=1` when installing the agent. This separately opt-in mode requires `iptables`; it enables IPv4 forwarding and narrowly scoped rules for Arcten Docker networks and configured WireGuard peers. It does not route arbitrary host traffic. The node list reports whether these rules are active. Minecraft network backends may then run on a different node from their Velocity proxy; Arcten publishes those backend ports only on the backend node's WireGuard address. Confirm that host firewalls allow the peer tunnel and forwarded workload traffic before moving players. Shared PostgreSQL standbys can be promoted manually after the old primary is externally fenced. Optional automatic failover is available for shared PostgreSQL servers only: it requires both agents to remain connected, captures the primary's final WAL LSN, stops and verifies the primary, and promotes only after the standby confirms replay through that exact checkpoint. It refuses to promote when either node is unreachable or standby recovery is uncertain. Async replication can still lose transactions that never reached the standby; a disconnected primary still requires external fencing and operator-led promotion.

For Minecraft, scheduled-workload, and web/worker persistent-data quotas, the agent state filesystem must be XFS mounted with `pquota` or `prjquota`, and `xfsprogs` must be installed. The installer configures the restricted quota helper for these directories. Existing nodes must run the current installer once before persistent volumes can be placed there. Web and worker volumes support checksum-verified S3-compatible backups, including optional daily or weekly retention schedules that run only while the service is already stopped, cross-node recovery into an empty target volume, and manual source-fenced cutover to a quota-capable recovery node. Connected sources must be stopped; unreachable sources require an operator's external fencing attestation. This does not provide continuous replication or automatic stateful failover. Service deletion remains blocked while a volume is attached. See [storage quotas](storage-quotas.md) for enforcement and existing-server upgrade behavior.

Requirements: Linux with systemd and Docker Engine. A system Node.js installation is optional; if Node.js 22 or later isn't available, the installer installs a private Node.js 22.23.3 runtime under `/opt/arcten-agent/runtime`, verifying the official archive against a checksum pinned in the installer. The installer:
- creates the `arcten-agent` user and adds it to the `docker` group (**this is root-equivalent on that host**; see security.md);
- uses a compatible system Node.js or installs its verified private runtime without changing the host's global Node.js installation;
- downloads the agent from your control plane and checks its SHA-256;
- generates the node's private key locally (it never leaves the machine), enrolls, and starts the `arcten-agent` systemd unit.

Check with `systemctl status arcten-agent` and `arcten-agent status`. The node appears as **Online** within seconds.

To remove a node: **Revoke** (it disconnects and exits with code 3, so systemd won't restart-loop it), then **Remove**, then `systemctl disable --now arcten-agent` on the host.

## Agent updates

Once a node runs under the launcher (installed by this script since 0.5.0), agent updates arrive automatically from Nodes → Agent updates. See [agent-updates.md](agent-updates.md). For nodes installed before 0.5.0, re-run this installer once.

## Upgrades

After updating the checkout, use `bash deploy/docker/upgrade-control-plane.sh` from the repository root. The script obtains a non-blocking lock in the backup directory to prevent overlapping upgrades, validates Compose configuration, and builds API/worker/web images before changing running services, creates an encrypted PostgreSQL/environment/master-key backup, starts the API first so migrations run, waits for its health check, then updates the worker and waits for it to remain running for 20 seconds before updating the web panel and waiting for its HTTP health check. If a gate fails, later services remain on their previous release; the encrypted backup is retained for operator-led recovery. Set `ARCTEN_ENV_FILE`, `ARCTEN_UPDATE_BACKUP_DIR`, or `ARCTEN_UPDATE_HEALTH_TIMEOUT_SECONDS` to override defaults. The backup script requires `age`; without an age recipient it prompts for a passphrase. Copy the backup off-host before relying on it for disaster recovery. If the API fails its health gate, the script leaves worker and web untouched; if either updated service fails its readiness gate, it retains the backup and reports the failure for operator recovery. Down-migrations aren't run automatically, and the script does not automatically roll back schema changes. Migration 0054 revokes legacy API tokens with no permission scopes; affected CLI users must run `arcten login` again and choose the required scopes.

The Arcten namespace cutover changes environment-variable names, Compose project and database defaults, agent protocol and bundle filenames, CLI credential location, and container labels. It is not a drop-in update for an existing installation. Before upgrading, back up PostgreSQL, the master key, and node data; map the existing environment settings to the `ARCTEN_` names in the current examples; retain and explicitly select the existing Compose data volume; and verify the database connection settings against the roles and database already in that volume. Reinstall each node agent using its existing state directory, then recreate managed containers so the agent can manage them under the new labels. Test the cutover from backups before changing a live deployment. Existing CLI users sign in again from the new CLI configuration path.

## Control-plane backups

Back up the control plane with `bash deploy/docker/backup-control-plane.sh [destination-directory]`. The age-encrypted archive includes PostgreSQL, the Compose `.env`, and `ARCTEN_MASTER_KEY`. For unattended backups, install `age` and `rclone` on the host, create an age recipient, configure a dedicated rclone remote directory and retention period, copy `deploy/docker/backup.env.example` to `/etc/arcten/backup.env`, edit the paths and recipient, and install `arcten-backup.service` and `arcten-backup.timer` into `/etc/systemd/system`. Set the service's `User`, `Group`, and `ExecStart` to match the account and checkout that can access Docker. The unit creates `/var/lib/arcten-backup` as a private service-owned state directory for local archives. Then run `systemctl daemon-reload && systemctl enable --now arcten-backup.timer`. Check runs with `systemctl list-timers arcten-backup.timer` and `journalctl -u arcten-backup.service`. The timer encrypts with the recipient and uploads the result to the configured rclone destination, pruning only Arcten archive files after the configured retention period. Keep the age private key outside this host. On a replacement host, use `restore-control-plane.sh --extract-env` to recover the encrypted Compose environment before starting the stack, then follow the database restore instructions in [configuration.md](configuration.md).

Minecraft backups and logical database dumps can be copied to an S3-compatible target configured in **Settings → Backup storage**. These copies protect data from loss of the source node, but they do not create a running replica or automatically fail over traffic. Restore a database backup into a compatible database on another connected node, then point applications at its new connection details.

Minecraft world recovery can restore an off-node backup into a compatible standalone server on another node. The target must be stopped and remains stopped after restore. Stop or fence the source and redirect player traffic before starting the recovered server.
