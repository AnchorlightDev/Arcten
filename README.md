# Lodestar

**by Anchorlight** — a self-hosted platform for websites, APIs, Minecraft servers, Velocity networks and databases across your own machines, managed from one panel.

> **Status: 0.1.0 (version pinned). Milestone 4 + agent auto-updates + granular access control.** Velocity networks: a proxy in front of private backends, generated forwarding secret, topology view and connection checks. Everything from M0–M2 (identity, real nodes over mutual TLS, web services from Git with zero-downtime deploys) plus **Minecraft servers**: Paper, Purpur, Vanilla or a custom jar, verified downloads, automatic Java selection, live console, file manager, live backups and restore, and player/CPU/memory metrics. Proxies/networks, databases and off-node backups are **not implemented yet**.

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
| Maintenance worker (session/token cleanup, lockout expiry) | ✅ |
| `lodestar` CLI: `status`, `version` | ✅ |
| Node agent: enrollment, mTLS, heartbeats, metrics, cert rotation and revocation | ✅ |
| Container lifecycle operations (managed containers only), operation history | ✅ |
| Resource-aware scheduler with explanations; maintenance and drain | ✅ |
| Linux installer + systemd unit | ✅ |
| Web app hosting from Git, zero-downtime deploys, rollback, logs | ✅ |
| Build engine (§10.2): Node.js & static-site builders (auto-detect, no Dockerfile needed) | ✅ |
| Optional OCI registry for immutable service images across nodes | ✅ (routing failover still planned) |
| Domains + Let's Encrypt HTTPS (Traefik edge), encrypted env vars | ✅ |
| GitHub App: private repos, push-to-deploy | ✅ (needs a real GitHub App to try; see M2 report) |
| Minecraft servers (Paper/Purpur/Vanilla/custom jar), console, files, backups, metrics | ✅ (Paper download path untested here; see M3 report) |
| Minecraft plugins & mods (§11.6): Modrinth search/install, upload, list, remove | ✅ |
| Scheduled Minecraft backups with on-node retention | ✅ |
| Velocity + Minecraft networks (single node) | ✅ (real player login through Velocity untested here; see M4 report) |
| Native Bedrock servers (§12): UDP, catalogue/custom download, shared lifecycle | ✅ (native binary run untested on this host) |
| Managed databases (§9): PostgreSQL/MySQL/MariaDB/Redis, persistent volume, connection reveal | ✅ |
| Monitoring & alerts (M5): health overview + auto-resolving alerts (node offline, workload failures) | ✅ |
| Platform backups, notification channels | ⏳ Milestone 5 |
| Per-node port bind address (`LODESTAR_AGENT_BIND_IP`) to keep workloads off public interfaces | ✅ |
| WireGuard multi-node networking | ⏳ Deferred — only needed for private cross-node traffic (single/LAN installs don't) |
| Agent auto-updates: signed releases, canary + batches, self-rollback ([guide](docs/agent-updates.md)) | ✅ (pulled forward) |
| Agent release publishing from CI + verified public GitHub Release import | ✅ |
| MFA (TOTP + recovery codes) | ✅ |
| Managed SFTP (§16): per-node gateway, scoped credentials, read-only, host-key fingerprint | ✅ (Minecraft servers) |
| Additional ports (§17): TCP/UDP allocations, conflict prevention, quotas, auto/manual | ✅ (Minecraft servers) |
| OIDC / Microsoft Entra ID single sign-on (PKCE, JWKS-verified) | ✅ |

## Repository layout

```
apps/api          Fastify control-plane API (TypeScript)
apps/worker       Background jobs
apps/web          Next.js panel
apps/agent        Lodestar Agent (bundles to one file; dials out over mTLS)
apps/cli          `lodestar` CLI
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
export LODESTAR_DATABASE_URL=postgres://lodestar:lodestar_dev@localhost:5432/lodestar
pnpm dev                                                   # api :8080, web :3000, worker
```

The API prints a one-time setup token on first start. Open <http://localhost:3000>, paste the token and create the Platform Owner.

See [docs/development.md](docs/development.md) for Windows/WSL2 notes and [docs/installation.md](docs/installation.md) for production.

## Tests

```bash
pnpm --filter @lodestar/api test        # 70 unit + integration tests incl. real gRPC/mTLS agent sessions
pnpm --filter @lodestar/agent test      # 7 agent tests
tests/e2e/reset-dev.sh && pnpm dev      # fresh stack, then:
pnpm test:e2e                           # 13 Playwright tests incl. a real agent on real Docker
                                        # (needs Docker + lodestar/probe:test, see tests/e2e/fixtures/probe)
```

## Documentation

- [Architecture decisions](docs/adr/0001-architecture.md)
- [Development setup](docs/development.md)
- [Production installation](docs/installation.md)
- [Configuration reference](docs/configuration.md)
- [Security](docs/security.md)
- [Milestone 0 report](docs/milestones/m0-report.md)
- [Milestone 1 report](docs/milestones/m1-report.md)
- [Changelog](CHANGELOG.md)
