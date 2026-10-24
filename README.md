# Arcten

A self-hosted platform for websites, APIs, Minecraft servers, Velocity networks and databases across your own machines, managed from one panel.

> **Status: 0.1.0 (version pinned). Milestone 5 is in progress.** Arcten includes identity and access controls, mutual-TLS nodes, Git and digest-pinned OCI web deployments, Minecraft Java and Bedrock servers, Velocity networks with WireGuard-connected backends, managed databases, monitoring, signed agent updates, and configurable off-node backups. Stateless web cold failover is opt-in and requires shared ingress, immutable registry images, verified DNS and node firewall attestations; it can recover after a node disconnects or a connected service remains unhealthy, stopping the source before cross-node recovery. PostgreSQL standby health is checked in the background; opt-in automatic promotion runs only while both nodes are reachable and the primary is confirmed stopped, while unreachable-node recovery still requires external fencing.

## What works today

| Area | State |
|---|---|
| First-run bootstrap (one-time console token, no default credentials) | ✅ |
| Sign-in: Argon2id, sessions, lockout, Redis rate limit, session revocation | ✅ |
| Organisations, roles (owner/admin/org admin/operator/developer/viewer) | ✅ |
| Granular access (§6): permission groups, custom roles, scoped grants with inheritance, Effective Permissions | ✅ |
| Projects: create, search, filter, paginate, edit (optimistic concurrency), archive | ✅ |
| Invitations (link-based) and role changes, with last-admin protection | ✅ |
| Audit log, with secret redaction | ✅ |
| OpenAPI 3.1 contract + generated TypeScript client | ✅ |
| Web panel (dark/light, desktop/mobile, WCAG AA checked) | ✅ |
| Global search (projects, services, Minecraft servers/networks and databases) | ✅ (organisation scoped; only resources visible to the signed-in user are returned) |
| PWA install, offline notice and prompted app updates | ✅ (offline fallback and bounded static-asset cache; private dashboard data and actions are never cached) |
| Maintenance worker (session/token cleanup, lockout expiry) | ✅ |
| `arcten` CLI: login/logout, status, resource lists, organisation-scoped Prometheus scrape and dedicated-database traffic rates, Minecraft TPS/MSPT/Spark min/median/p95/max metrics and backup scheduling/restore/cross-node recovery, service deploy/actions/logs/revisions/rollback and TCP/UDP port allocation, scheduled-command CRUD and run-now controls, daily/weekly workload backup schedules with retention, manual backup/restore/delete, persistent-job SFTP credential management, managed database bindings, database lifecycle and backup/recovery controls, PostgreSQL standby create/status/promote/discard and guarded automatic-failover controls, node maintenance/drain/update controls, WireGuard mesh reconciliation, alerts, version | ✅ |
| Node agent: enrollment, mTLS, heartbeats, metrics, cert rotation and revocation | ✅ |
| CI security scans: workspace dependency audit and API/worker/web image scans | ✅ (high and critical OS/library vulnerabilities, embedded secrets, and image configuration are scanned; high/critical findings gate CI) |
| Container lifecycle operations (managed containers only), operation history | ✅ |
| Resource-aware scheduler with explanations; maintenance and drain | ✅ |
| Linux installer + systemd unit | ✅ |
| Web app hosting from Git, zero-downtime deploys, rollback, logs | ✅ (optional node-local persistent volumes for web apps and workers have XFS byte/inode quotas, manual or daily/weekly retention-managed checksum-verified off-node backups while stopped, recovery to another node from an empty volume, and manual source-fenced cutover; automated stateful cold failover is not available; writable-layer byte limits require a compatible Docker storage driver) |
| Background workers and scheduled workloads (IANA timezone cron, immutable prepared images, isolated one-shot runs, optional persistent data mounts, resource reservation, run history) | ✅ (per-schedule concurrency up to 10 without persistent mounts; persistent data remains node-local with manual or scheduled checksum-verified S3 backup/restore and configurable retention, cross-node recovery, and configurable hard XFS byte/inode quotas where supported; writable-layer byte limits require compatible Docker storage) |
| Build engine (§10.2): auto-detected Node.js, Python, PHP, Go, Java, Ruby, .NET, Rust, static-site and custom Dockerfile providers | ✅ (new language presets need real-project deployment verification) |
| Optional OCI registry and digest-pinned prebuilt images | ✅ (encrypted per-service credentials for prebuilt image pulls; build pushes use platform registry settings) |
| Shared control-plane ingress routes panel and service domains to nodes | ✅ |
| Network protection | Partial (Cloudflare-proxied service hostnames receive source-IP allowlists at shared ingress and node edge; standalone Java TCP and Bedrock UDP origins can be restricted behind manually configured Cloudflare Spectrum; node-wide SYN pressure and baseline-relative traffic-spike alerts are available, plus per-container traffic rates for web apps, static sites, workers, Minecraft servers, and dedicated databases, with traffic-spike alerts for each workload type; connection attribution, per-logical-database attribution on shared engines, provider mitigation events, and automatic Spectrum app provisioning are not integrated.) |
| Stateless web cold failover with capacity reservation and ingress fencing | ✅ (opt-in; recovers disconnected nodes or persistently unhealthy services; requires operator firewall setup and stable ingress host) |
| Domains + Let's Encrypt HTTPS (Traefik edge), encrypted env vars | ✅ |
| GitHub App: private repos, push-to-deploy | ✅ (needs a real GitHub App to try; see M2 report) |
| Minecraft servers (Paper/Purpur/Vanilla/Fabric/Forge/NeoForge/custom jar), console, files, Java player actions, backups, metrics | ✅ (Forge 1.17+ and calendar-version releases, plus NeoForge, use checksum-verified standalone server installers; modpacks are not installed. Java player actions are audited and permission-scoped. Docker writable-layer and persistent world-data byte/inode quotas require compatible XFS storage; live upstream installer downloads untested here) |
| Minecraft plugins & mods (§11.6): Modrinth search/install, upload, list, remove; one-click stable Spark mod setup for compatible Fabric/Forge/NeoForge versions | ✅ (verified downloads; install is explicit and requires a stopped server) |
| Scheduled Minecraft backups | ✅ (daily or weekly snapshots with retention; off-node copies use configured S3-compatible storage, and cross-node recovery requires a stopped compatible target and source fencing) |
| Velocity + Minecraft networks (single-node Docker bridge or cross-node WireGuard backends) | ✅ (cross-node diagnostics verify overlay reachability, backend-node port binding, bridge membership and forwarding config; player login and firewall behavior need live-node verification) |
| Native Bedrock servers (§12): UDP, automatically refreshed official catalogue/custom download, shared lifecycle | ✅ (node verifies the catalogue SHA-256; native binary run untested on this host) |
| Managed databases (§9): shared per-engine server on each node with per-app logical databases; dynamic service bindings; legacy dedicated instances preserved | ✅ (1 GiB writable-layer cap requires compatible Docker storage; shared, legacy dedicated, and PostgreSQL standby volumes receive XFS byte/inode quotas on supported nodes; PostgreSQL standby monitoring, guarded opt-in automatic promotion while both nodes are reachable, manual promotion after external fencing when a node is unreachable; bound services redeploy after promotion; old primaries are stopped on reconnect) |
| Monitoring & alerts (M5): health overview, service CPU/memory charts and limit utilization, Prometheus scrape, Minecraft TPS/MSPT and Spark min/median/p95/max tick duration for Paper/Purpur and Spark-capable Fabric/Forge/NeoForge/custom Java servers, auto-resolving alerts (node/workload failures, sustained node and service CPU/memory pressure, low disk, node/service/Minecraft network traffic spikes, low Minecraft TPS/high MSPT, deployment/backup/scheduled-command failure, stale scheduled service-volume recovery points, database-binding redeploy and cold-failover failure) | ✅ (90% CPU/memory, 20% free-disk warning / 10% critical, 18 TPS and 50 ms MSPT defaults, with per-organisation Minecraft thresholds; optional privacy-minimized Sentry error reporting) |
| Alert notifications: browser push, signed webhooks, Discord and email (durable retries) | ✅ (browser push and email require worker configuration) |
| Customer workload image scanning before deploy | ✅ (blocks fixable critical vulnerabilities, high/critical embedded secrets, and critical image misconfigurations; logs scanner metadata without exposing secret values or arbitrary image configuration) |
| Off-node Minecraft backups (S3-compatible copies, checksum-verified restore) | ✅ (cross-node restore targets stay stopped for operator-fenced cutover) |
| Managed database backups: off-node logical dumps, schedules, retention and cross-node recovery copies | ✅ (manual application cutover required) |
| Encrypted control-plane database + master-key backup/restore scripts | ✅ (daily systemd timer and rclone off-host upload available) |
| Per-node port bind address (`ARCTEN_AGENT_BIND_IP`) to keep workloads off public interfaces | ✅ |
| Cloudflare Spectrum origin filtering for Java and Bedrock Minecraft | ✅ (manual Spectrum app configuration in Cloudflare; Arcten restricts TCP or UDP origin ports to Cloudflare IPv4 ranges, refreshes every six hours, and fails closed after 24 hours without a fresh range list; protocol availability depends on the Cloudflare plan; automatic Spectrum app provisioning is unsupported) |
| WireGuard multi-node networking | ✅ (opt-in full mesh with persisted 10.254.0.0/16 addresses, cross-node Minecraft backends, overlay-bound shared database servers, and opt-in workload routing; PostgreSQL standby promotion is guarded and only automatic when both agents are connected and the primary is confirmed stopped; disconnected-primary promotion requires external fencing and operator action) |
| Agent auto-updates: signed releases, canary + batches, self-rollback ([guide](docs/agent-updates.md)) | ✅ (pulled forward) |
| Production control-plane releases | ✅ (stable version tags publish versioned API, worker and web GHCR images after CI, browser E2E and image scans; host updater pulls the matching images behind its encrypted backup and sequential API, worker-stability, and web health gates; first GHCR package visibility/authentication setup is operator-managed) |
| Agent release publishing from CI + verified public GitHub Release import | ✅ |
| MFA (TOTP + recovery codes) | ✅ |
| Managed SFTP (§16): per-node gateway, scoped credentials, read-only, host-key fingerprint | ✅ (Minecraft files, web/worker persistent volumes, and scheduled-job data; connected-node revocation closes active sessions and offline revocation is queued) |
| Additional ports (§17): TCP/UDP allocations, conflict prevention, quotas, auto/manual | ✅ (Minecraft servers and deployed services; service ports apply through a config deployment) |
| OIDC / Microsoft Entra ID single sign-on (PKCE, JWKS-verified) | ✅ |

## Repository layout

```
apps/api          Fastify control-plane API (TypeScript)
apps/worker       Background jobs
apps/web          Next.js panel
apps/agent        Arcten Agent (bundles to one file; dials out over mTLS)
apps/cli          `arcten` CLI
packages/contracts    Generated OpenAPI 3.1 contract
packages/api-client   Generated typed client used by web and CLI
database/migrations   SQL migrations (applied automatically by the API)
deploy/docker         Dockerfile and Compose files
docs/                 ADRs and guides
tests/e2e             Playwright end-to-end and accessibility tests
```

## Quick start (development)

Requirements: Node 22+, pnpm 10, PostgreSQL 16 and Redis 7 (or Docker for those two).

```bash
pnpm install
docker compose -f deploy/docker/compose.dev.yml up -d     # Postgres + Redis
export ARCTEN_DATABASE_URL=postgres://arcten:arcten_dev@localhost:5432/arcten
pnpm dev                                                   # api :8080, web :3000, worker
```

The API prints a one-time setup token on first start. Open <http://localhost:3000>, paste the token and create the Platform Owner.

See [docs/development.md](docs/development.md) for Windows/WSL2 notes and [docs/installation.md](docs/installation.md) for production.

## Tests

```bash
pnpm --filter @arcten/api test        # 70 unit + integration tests incl. real gRPC/mTLS agent sessions
pnpm --filter @arcten/agent test      # 7 agent tests
tests/e2e/reset-dev.sh && pnpm dev      # fresh stack, then:
pnpm test:e2e                           # 13 Playwright tests incl. a real agent on real Docker
                                        # (needs Docker + arcten/probe:test, see tests/e2e/fixtures/probe)
```

## Updating a production install

The control plane runs from a Git checkout (default `/opt/arcten`) owned by the `arcten` account. Updates rebuild the API, worker and web images from that checkout; `.env`, keys and data are kept.

### Manual update (SSH)

1. Push your changes to the tracked branch (for example `staging`).
2. On the control-plane host:

   ```bash
   sudo -v
   cd /opt/arcten
   sudo -u arcten git fetch origin
   sudo -u arcten git checkout -B staging origin/staging   # works even after the host updater left a detached checkout
   sudo bash install.sh             # rebuilds and restarts in the background (3–5 minutes)
   ```

   Follow progress with `sudo tail -f /var/log/arcten-install.log`. The log is cleared each time `install.sh` starts.
3. Confirm the images were rebuilt:

   ```bash
   sudo docker images --format '{{.Repository}}\t{{.CreatedSince}}' | grep arcten-
   ```

   If they are still old, the build failed. Rebuild one image directly to see the error, for example the web app:

   ```bash
   sudo docker compose -f deploy/docker/compose.yml --env-file deploy/docker/.env --progress=plain build web 2>&1 | tee ~/web-build.log | tail -60
   ```

4. When agent code or `packages/contracts/agent.proto` changed, update each node agent. Running the installer without an enrolment token keeps the node's identity:

   ```bash
   curl -fsSL https://<panel>/api/v1/agent/install.sh | sudo ARCTEN_URL=https://<panel> bash
   ```

   The installer rewrites the gateway address in `/var/lib/arcten-agent/node.json` from `ARCTEN_AGENT_GATEWAY_ADDRESS`. A node that runs on the control-plane host itself can use `127.0.0.1:8443` instead; reapply that and restart `arcten-agent` after reinstalling.

### Panel update (self-updater)

After the one-time host setup in [Control-plane updates](docs/platform-updates.md), a platform administrator schedules a commit from **Platform updates**. The host updater pulls it, creates an encrypted backup (set `ARCTEN_AGE_RECIPIENT` in `/etc/arcten/updater.env` so it never waits for a passphrase), rebuilds and switches over after the API passes its health check. The self-updater updates the control plane only; node agents still need step 4 above until signed agent releases are configured.

### Storage prerequisites for nodes

Minecraft servers, persistent volumes and Docker disk limits require `/var/lib/docker` and `/var/lib/arcten-agent` on XFS mounted with `prjquota`, Docker using the `overlay2` driver (`"features": { "containerd-snapshotter": false }` on Docker 29+), and the Docker Buildx plugin. After moving these directories, restart `arcten-volume-quota` and then `arcten-agent` so the node reports its new capabilities. Add `RequiresMountsFor=` drop-ins for `docker`, `arcten-agent` and `arcten-volume-quota` so they wait for the mounts at boot. See [Storage quotas](docs/storage-quotas.md).

## Documentation

- [Architecture decisions](docs/adr/0001-architecture.md)
- [Development setup](docs/development.md)
- [Production installation](docs/installation.md)
- [Disaster recovery runbook](docs/disaster-recovery.md)
- [Control-plane updates](docs/platform-updates.md)
- [Configuration reference](docs/configuration.md)
- [Web build providers](docs/build-providers.md)
- [Security](docs/security.md)
- [Milestone 0 report](docs/milestones/m0-report.md)
- [Milestone 1 report](docs/milestones/m1-report.md)
- [Changelog](CHANGELOG.md)
