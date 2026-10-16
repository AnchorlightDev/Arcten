# Arcten

A self-hosted platform for websites, APIs, Minecraft servers, Velocity networks and databases across your own machines, managed from one panel.

> **Status: 0.1.0 (version pinned). Milestone 5 is in progress.** Arcten includes identity and access controls, mutual-TLS nodes, Git and digest-pinned OCI web deployments, Minecraft Java and Bedrock servers, Velocity networks with WireGuard-connected backends, managed databases, monitoring, signed agent updates, and configurable off-node backups. Stateless web cold failover is opt-in and requires shared ingress, immutable registry images, verified DNS and node firewall attestations. PostgreSQL standby health is checked in the background; promotion remains manual and requires fencing the old primary.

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
| PWA install, offline notice and prompted app updates | ✅ (network-only; no dashboard data or actions cached) |
| Maintenance worker (session/token cleanup, lockout expiry) | ✅ |
| `arcten` CLI: login/logout, status, resource lists, Minecraft TPS/MSPT/Spark median/p95 metrics, service deploy/actions/logs/revisions/rollback, database lifecycle and PostgreSQL standby create/status/promote/discard commands with explicit safety acknowledgements, node maintenance/drain/update controls and WireGuard mesh reconciliation, version | ✅ |
| Node agent: enrollment, mTLS, heartbeats, metrics, cert rotation and revocation | ✅ |
| Container lifecycle operations (managed containers only), operation history | ✅ |
| Resource-aware scheduler with explanations; maintenance and drain | ✅ |
| Linux installer + systemd unit | ✅ |
| Web app hosting from Git, zero-downtime deploys, rollback, logs | ✅ |
| Background workers and scheduled workloads (IANA timezone cron, immutable prepared images, isolated one-shot runs, optional persistent data mounts, resource reservation, run history) | ✅ (persistent data is node-local and unbounded; parallel runs remain disabled) |
| Build engine (§10.2): auto-detected Node.js, Python, PHP, Go, Java, static-site and custom Dockerfile providers | ✅ (new language presets need real-project deployment verification) |
| Optional OCI registry and digest-pinned prebuilt images | ✅ (encrypted per-service credentials for prebuilt image pulls; build pushes use platform registry settings) |
| Shared control-plane ingress routes panel and service domains to nodes | ✅ |
| Stateless web cold failover with capacity reservation and ingress fencing | ✅ (opt-in; requires operator firewall setup and stable ingress host) |
| Domains + Let's Encrypt HTTPS (Traefik edge), encrypted env vars | ✅ |
| GitHub App: private repos, push-to-deploy | ✅ (needs a real GitHub App to try; see M2 report) |
| Minecraft servers (Paper/Purpur/Vanilla/custom jar), console, files, backups, metrics | ✅ (Paper download path untested here; see M3 report) |
| Minecraft plugins & mods (§11.6): Modrinth search/install, upload, list, remove | ✅ |
| Scheduled Minecraft backups with on-node retention | ✅ |
| Velocity + Minecraft networks (single-node Docker bridge or cross-node WireGuard backends) | ✅ (cross-node player login and firewall behavior need live-node verification) |
| Native Bedrock servers (§12): UDP, catalogue/custom download, shared lifecycle | ✅ (native binary run untested on this host) |
| Managed databases (§9): shared per-engine server on each node with per-app logical databases; legacy dedicated instances preserved | ✅ (PostgreSQL standby monitoring and manual promotion; automatic failover remains planned) |
| Monitoring & alerts (M5): health overview, service CPU/memory charts and limit utilization, Prometheus scrape, Minecraft TPS/MSPT and Spark median/p95 tick duration for Paper/Purpur and Spark-capable custom Java servers, auto-resolving alerts (node/workload failures, sustained node and service CPU/memory pressure, low disk, low Minecraft TPS/high MSPT, deployment/backup failure) | ✅ (90% CPU/memory, 10% free-disk, 18 TPS and 50 ms MSPT defaults, with per-organisation Minecraft thresholds; optional privacy-minimized Sentry error reporting) |
| Alert notifications: signed webhooks, Discord and email (encrypted destinations, durable retries) | ✅ (platform-wide; email requires worker SMTP settings) |
| Off-node Minecraft backups (S3-compatible copies, checksum-verified restore) | ✅ (cross-node restore targets stay stopped for operator-fenced cutover) |
| Managed database backups: off-node logical dumps, schedules, retention and cross-node recovery copies | ✅ (manual application cutover required) |
| Encrypted control-plane database + master-key backup/restore scripts | ✅ (daily systemd timer and rclone off-host upload available) |
| Per-node port bind address (`ARCTEN_AGENT_BIND_IP`) to keep workloads off public interfaces | ✅ |
| WireGuard multi-node networking | ⏳ In progress: optional agent interface, persisted 10.254.0.0/16 addresses, explicit platform-admin mesh reconciliation, overlay-bound shared-database and Minecraft backend ports, opt-in workload routing; automatic database failover remains incomplete |
| Agent auto-updates: signed releases, canary + batches, self-rollback ([guide](docs/agent-updates.md)) | ✅ (pulled forward) |
| Agent release publishing from CI + verified public GitHub Release import | ✅ |
| MFA (TOTP + recovery codes) | ✅ |
| Managed SFTP (§16): per-node gateway, scoped credentials, read-only, host-key fingerprint | ✅ (Minecraft servers; connected-node revocation closes active sessions and offline revocation is queued) |
| Additional ports (§17): TCP/UDP allocations, conflict prevention, quotas, auto/manual | ✅ (Minecraft servers) |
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

## Documentation

- [Architecture decisions](docs/adr/0001-architecture.md)
- [Development setup](docs/development.md)
- [Production installation](docs/installation.md)
- [Configuration reference](docs/configuration.md)
- [Web build providers](docs/build-providers.md)
- [Security](docs/security.md)
- [Milestone 0 report](docs/milestones/m0-report.md)
- [Milestone 1 report](docs/milestones/m1-report.md)
- [Changelog](CHANGELOG.md)
