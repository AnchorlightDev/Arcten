<p align="center">
  <img src="assets/Logos/PNG/arcten_horizontal_color_960px.png" alt="Arcten" width="420">
</p>

<p align="center">
  <strong>Your own hosting platform, on your own machines.</strong><br>
  Websites, APIs, Minecraft servers and databases, deployed and run from one panel.
</p>

<p align="center">
  <img alt="Version" src="https://img.shields.io/badge/version-1.0.0-2563eb">
  <img alt="Status" src="https://img.shields.io/badge/status-early%20access-f59e0b">
  <img alt="Node" src="https://img.shields.io/badge/node-%E2%89%A522-339933">
  <img alt="Self-hosted" src="https://img.shields.io/badge/self--hosted-yes-0f172a">
</p>

---

Arcten turns a handful of Linux servers into a private cloud. Push a Git repo and it's built, scanned and live behind HTTPS. Spin up a Paper server with plugins in a couple of clicks. Give an app a database and its connection string arrives on its own. All of it runs on hardware you control, with no per-seat pricing and no lock-in.

## Why Arcten

- **One panel for everything you host.** Web apps, background workers, scheduled jobs, Minecraft Java and Bedrock, Velocity networks and databases live side by side, grouped by project and organisation.
- **Push to deploy, safely.** Arcten detects your stack, builds the image, scans it for vulnerabilities and secrets, then switches traffic with zero downtime. A bad release never takes the old one down.
- **Made for Minecraft communities.** Install plugins from Modrinth or SpigotMC, keep them updated automatically, watch TPS and MSPT live, and back up worlds off-site on a schedule.
- **Secure by default.** Nodes connect over mutual TLS, secrets are encrypted at rest, and access is controlled per resource. Sign in with MFA or Microsoft Entra ID, and every action is audited.
- **It looks after itself.** Signed agent releases roll out in canary batches, the panel updates itself inside a maintenance window behind backups and health checks, and services come back in the right order after a reboot.

## What you can host

| | |
|---|---|
| 🌐 **Websites & APIs** | Deploy from GitHub (private repos, push-to-deploy) or a prebuilt image. Node.js, Python, PHP, Go, Java, Ruby, .NET, Rust and static sites are detected automatically, or bring your own Dockerfile. Custom domains with Let's Encrypt, or publish through Cloudflare Tunnel with no open ports. |
| ⚙️ **Workers & jobs** | Long-running workers and cron-scheduled jobs with time zones, run history and optional persistent storage. |
| ⛏️ **Minecraft** | Paper, Purpur, Vanilla, Fabric, Forge, NeoForge, Velocity and native Bedrock. Web console, file manager, SFTP, player tools, plugin and mod management, and Spark-powered performance metrics. |
| 🕸️ **Networks** | Velocity proxies with backends on one node or spread across several over WireGuard. |
| 🗄️ **Databases** | PostgreSQL, MySQL, MariaDB and Redis, shared per node or dedicated, with service bindings, scheduled off-site backups and PostgreSQL standbys. |

## Built for running in production

- **Monitoring and alerts.** Live dashboards, a Prometheus endpoint, and alerts for downtime, resource pressure, low TPS, traffic spikes and failed deployments. Notifications go to browser push, email, Discord or signed webhooks.
- **Backups.** Scheduled, checksum-verified backups to any S3-compatible storage for worlds, volumes and databases, with restore to the same or a different node.
- **Smart placement.** A resource-aware scheduler places each workload on a node with capacity and explains its choice. Ports are allocated automatically, checked against what's already in use, and tested for reachability from the internet.
- **Network protection.** Restrict origins to Cloudflare, use Cloudflare Spectrum for game ports, and get alerts for SYN floods and unusual traffic.
- **Recovery.** Opt-in cold failover moves stateless web apps off a failed node.
- **Your phone works too.** The panel is responsive, installable as an app, and checked for WCAG AA contrast in light and dark mode.

## How it works

```mermaid
flowchart LR
    You([You]) -->|panel, CLI, API| CP
    subgraph CP[Control plane]
        Web[Panel] --- API[API & agent gateway] --- Worker[Worker]
        API --- DB[(Postgres)] & Redis[(Redis)]
        Ingress[Ingress & HTTPS]
    end
    Users([Visitors & players]) --> Ingress
    Ingress --> N1 & N2
    API <-->|mutual TLS| N1[Node agent<br/>Docker]
    API <-->|mutual TLS| N2[Node agent<br/>Docker]
    N1 <-.->|WireGuard| N2
```

The **control plane** hosts the panel, API and background worker. Each **node** runs a small agent that dials out to the control plane over mutual TLS, so nodes never need an inbound management port. The agent runs workloads as hardened Docker containers. One machine can run both.

## Get started

### Install on a server

You'll need Ubuntu 24.04 or Debian 12 with Docker, at least 2 vCPU and 2 GB RAM, and a domain name.

```bash
git clone https://github.com/AnchorlightDev/Arcten.git /opt/arcten
cd /opt/arcten
sudo DOMAIN=panel.example.com GATEWAY_HOST=gateway.example.com bash install.sh
```

The installer runs in the background, so it survives a dropped SSH session. It prints a one-time setup token when it finishes. Open your panel, paste the token and create the first administrator. Then add nodes from **Nodes → Add node**.

To run the control plane and a node on a single machine, see [the all-in-one guide](deploy/all-in-one/README.md). For every configuration option, see [Production installation](docs/installation.md).

### Run it locally

You'll need Node 22+, pnpm 10, and Docker (for Postgres and Redis).

```bash
pnpm install
docker compose -f deploy/docker/compose.dev.yml up -d
export ARCTEN_DATABASE_URL=postgres://arcten:arcten_dev@localhost:5432/arcten
pnpm dev     # API on :8080, panel on :3000, plus the worker
```

Open <http://localhost:3000> and paste the setup token from the API's output. See [Development setup](docs/development.md) for Windows/WSL2 notes.

## Project status

Arcten is at its **first stable release (1.0.0)**. The core platform is in daily use. Some features still need verification on more hardware and networks; [Feature status](docs/features.md) covers each area in detail, including its limits.

## Documentation

| Guide | |
|---|---|
| [Production installation](docs/installation.md) | Control plane, firewall and adding nodes |
| [Updating](docs/updating.md) | Manual and self-updates, node storage prerequisites |
| [Control-plane updates](docs/platform-updates.md) | Setting up the self-updater |
| [Agent updates](docs/agent-updates.md) | Signed releases, canaries and rollback |
| [Storage quotas](docs/storage-quotas.md) | XFS setup for disk limits |
| [Configuration reference](docs/configuration.md) | Every environment variable |
| [Build providers](docs/build-providers.md) | How apps are detected and built |
| [Connecting Claude with MCP](docs/mcp.md) | Remote and local MCP server, tokens and tools |
| [Disaster recovery](docs/disaster-recovery.md) | Backups and restoring the control plane |
| [Security](docs/security.md) | Threat model and hardening |
| [Feature status](docs/features.md) | What's done, what's partial, what's next |
| [Architecture decisions](docs/adr/0001-architecture.md) | Why it's built this way |
| [Changelog](CHANGELOG.md) | Release notes |

<details>
<summary><strong>Repository layout</strong></summary>

```
apps/api              Fastify control-plane API (TypeScript)
apps/worker           Background jobs
apps/web              Next.js panel
apps/agent            Node agent (single bundled file, dials out over mTLS)
apps/cli              `arcten` command-line tool
packages/contracts    OpenAPI 3.1 contract
packages/api-client   Typed client used by the panel and CLI
database/migrations   SQL migrations (applied automatically)
deploy/               Docker, Linux and all-in-one installers
docs/                 Guides and architecture decisions
tests/e2e             Playwright end-to-end and accessibility tests
```

</details>

---

<p align="center">Built by <strong>Anchorlight</strong> · © 2026 Anchorlight</p>
