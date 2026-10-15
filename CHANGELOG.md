# Changelog

## 0.4.0 — Milestone 3: Minecraft hosting (2026-10-15)

### Added
- Migration `0004_minecraft`: servers, console lines, backups, restores, metrics, Minecraft runtime settings.
- Server software catalogue: Paper (Fill API v3, sha256), Purpur (md5), Vanilla (Mojang manifest, sha1), Custom JAR (https + sha256). Java version chosen per Minecraft version; Java images configurable per major version.
- Agent: verified jar download, EULA + server.properties management (port/RCON locked), Java container as the agent user with all capabilities dropped, Aikar's flags, graceful stop via the console (`stop`, then SIGTERM/SIGKILL only on timeout), kill, live console streaming (new `ConsoleOutput` gRPC message), commands over stdin, readiness from the server's "Done" line, status ping for players/version, CPU/memory sampling.
- File manager confined to the server folder (no traversal, no symlinks, jar folder hidden), optimistic save, upload/download up to 48 MiB; file contents are scrubbed from the operations table after use.
- Backups: live (autosave paused, world flushed, resumed) tar.gz with sha256; restore verifies the checksum, stops the server, swaps files atomically with rollback on failure, restarts it.
- API: 22 Minecraft endpoints, scheduler placement with game-port allocation, audit for EULA acceptance, console commands, file writes and backups.
- Worker: Minecraft reconciler (lifecycle, backups, restores), pruning of console lines and metrics.
- Panel: Minecraft Servers list, create form, server page (overview with charts, console, files with editor, backups, settings), Minecraft runtime settings.
- Tests: 19 API tests, 9 real-Docker agent tests, 7 Playwright tests (independent `minecraft-protocol` client).

### Fixed
- One of Aikar's JVM flags was misspelled, so Java refused to start; caught by the browser test.
- Console could show a line twice when two polls overlapped.

## 0.3.0 — Milestone 2: Web hosting (2026-10-15)

### Added
- Migration `0003_services`: services, revisions (with encrypted env snapshots), deployments (one active per service), operation logs, environment variables, domains, GitHub installations and webhook deliveries, edge settings.
- Services API: create/list/get/update/delete, deploy latest or a specific commit, redeploy, exact rollback, cancel, start/stop/restart, deployment feed, live build/deploy logs, runtime logs, environment variables (secret, build-time, reveal with audit), domains with DNS check, edge settings.
- Agent: `image.build` (git fetch of the exact ref + BuildKit), `service.deploy` (health-gated swap behind the edge, verified through a revision-unique probe host, 2 s drain, crash detection via restart count), `service.routes/logs/start/stop/restart/remove`, `edge.ensure` (Traefik with file provider and Let's Encrypt).
- Secret injection at dispatch (`$inject`) so values never reach the database in operations or logs.
- Worker deployment orchestrator (queued → building → deploying → live/failed), resumes after restarts; newer queued deploys supersede older ones.
- GitHub App integration: install flow with signed state, installation tokens, HMAC-verified webhooks with delivery dedupe, push-to-deploy.
- Panel: Services list, new-service form, service page (overview, deployments, live deployment logs, runtime logs, environment, domains, settings), org-wide Deployments feed, Settings → Integrations (GitHub App, edge proxy).
- Tests: 23 new API tests (93 total), 5 real-Docker agent workload tests, 5 Playwright tests for the full deploy/update/fail/rollback flow.

### Fixed
- A re-enrolled agent with a new state directory reused an edge container mounted on the old directory, so routes never applied. The edge fingerprint now includes the state directory.
- Log timestamps on dark log panels failed WCAG contrast.

## 0.2.0 — Milestone 1: Node management (2026-10-15)

### Added
- Migration `0002_nodes`: nodes, enrollment tokens, node certificates, node metrics, operations, resource reservations, port allocations, encrypted platform secrets.
- Internal CA (node-forge) with the CA key encrypted at rest under `LODESTAR_MASTER_KEY` (AES-256-GCM).
- Agent gateway: gRPC bidirectional stream over mutual TLS (`packages/contracts/agent.proto`), with serial-based revocation checks, superseding duplicate connections, Redis-signalled dispatch plus a sweep.
- Lodestar Agent: enrollment (local key + CSR), heartbeats with CPU/memory/disk/network, Docker container inventory, allowlisted operations with a replay journal and per-container ordering, automatic certificate rotation, reconnect with backoff, exit code 3 when revoked.
- Node API: enrollment tokens, list/detail, labels/roles/maintenance/drain/reserves/overcommit (optimistic concurrency), metrics window, operations with idempotency keys, revoke, remove, scheduler dry-run.
- Resource-aware scheduler (allocatable = capacity − system reserve − reservations; explicit overcommit; role preference; labels; port collisions; explanations).
- Worker jobs: mark silent nodes offline, time out operations, prune node metrics after 24 h.
- Panel: Nodes list with capacity, add-node wizard with live "waiting for node", node detail (capacity, CPU/memory/network charts, containers with actions, operations, system facts, certificates, maintenance/drain/rotate/revoke/remove), placement check, overview node count.
- Linux installer (`deploy/linux/install-agent.sh`) with checksum verification, dedicated user and a hardened systemd unit.
- Tests: scheduler (12), real agent ↔ gateway integration (13), agent executor (7), Playwright node flow on real Docker (5).

### Fixed
- Org audit view no longer shows platform-level events of members; only their sign-in/session events.


## 0.1.0 — Milestone 0 (2026-10-15)

### Added
- TypeScript monorepo (pnpm): API (Fastify + Zod), worker, web panel (Next.js), CLI, agent placeholder.
- PostgreSQL schema `0001_identity`: users, sessions, MFA credential storage, bootstrap tokens, organisations, memberships, invitations, projects, project memberships, API tokens, audit events, platform settings.
- First-run bootstrap with a one-time console token.
- Argon2id sign-in, sessions, lockout, Redis rate limiting, session management.
- Organisations, RBAC, projects (CRUD, search, filter, pagination, optimistic concurrency, confirmed archive).
- Link-based invitations, role changes, last-admin protection.
- Audit log with member sign-in events and secret redaction.
- OpenAPI 3.1 contract generated from route schemas, with a generated TypeScript client.
- Panel: overview, projects, project detail, activity, settings (organisation, members, sessions), honest milestone pages, dark/light, mobile drawer.
- Maintenance worker with Redis leases.
- 45 API tests, 8 Playwright tests (desktop + mobile, axe WCAG AA).
- Dockerfile, Compose files and GitHub Actions CI.

### Changed
- Implementation language is TypeScript throughout, rather than Go as originally specified (see ADR 0001).
