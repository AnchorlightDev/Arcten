# ADR 0001 — Arcten architecture

- **Status:** Accepted (Milestone 0)
- **Date:** 2026-10-15
- **Deciders:** Ben (Anchorlight)

## Context

Arcten is a self-hosted platform for web apps, Minecraft servers, Velocity networks and databases across many nodes. The original specification proposed Go for the control plane and node agent. Before implementation started, the decision was taken to build **everything in TypeScript on Node.js 22**.

## 1. Language: TypeScript everywhere (supersedes "Go for API and agent")

**Decision.** The API, worker, agent, CLI and web panel are all TypeScript.

**Why.**
- One language and one toolchain (pnpm workspace) for a small team, so one engineer can work across the stack.
- API types come from one source: Zod route schemas → OpenAPI 3.1 → generated client (`packages/api-client`). Nothing is duplicated by hand.
- Fastify + Zod gives request validation, serialisation and the OpenAPI contract from the same definitions.

**Trade-offs we accept.**
- The agent will be heavier than a static Go binary (~50–70 MB RSS rather than ~15 MB). It will ship as a single-file executable (Node SEA) so nodes don't need a Node install.
- CPU-heavy work (archive extraction, checksums) runs in worker threads or native tools, not on the event loop.
- If agent footprint becomes a real problem, the agent ↔ control-plane protocol is defined as a contract (see §2), so the agent can be rewritten in Go without changing the control plane.

Major libraries: Fastify 5, Zod 3, postgres.js, ioredis, @node-rs/argon2, Next.js 15, TanStack Query, Radix UI, Tailwind 3.

## 2. Agent communication (Milestone 1)

- **Outbound only.** The agent dials the control plane, and nodes expose no inbound management port. This works behind NAT and CGNAT.
- **Enrollment.** An admin generates a one-time, short-lived enrollment token (stored only as a SHA-256 hash, as with sessions and invites). The agent presents it once with a CSR; the control plane's internal CA signs a node certificate bound to the node ID.
- **Transport.** gRPC (`@grpc/grpc-js`) over **mutual TLS** with a bidirectional stream per node. Heartbeats and observed state flow up; operations flow down. Certificates are short-lived (default 30 days) and auto-rotated at two-thirds of their lifetime. Revocation is a denylist checked on every stream open.
- **Contract.** The protocol is defined in `packages/contracts/agent.proto` (added in M1) and versioned independently of the HTTP API.
- **Disconnection.** A node that misses heartbeats becomes `unknown`, never `stopped`. Workloads keep running. On reconnect, the agent sends a full observed-state snapshot and the control plane reconciles it (§4).

## 3. Workload representation

`services` is the shared table: id, project, kind, desired state, revision and placement. Each kind has its own spec table and controller:

| kind | spec table | controller concerns |
|---|---|---|
| `web_application`, `static_site`, `background_worker`, `scheduled_job` | `web_service_specs` | build → release → health-gated rollout |
| `minecraft_server` | `minecraft_server_specs` | software/version/Java matrix, world volume, console, EULA |
| `minecraft_proxy` | `minecraft_proxy_specs` | Velocity config, forwarding secret, backend registry |
| `managed_database` | `database_specs` | engine-native backup, credential rotation |

Minecraft **networks** are a grouping resource (`minecraft_networks` plus membership), not a service. Common operations (start, stop, restart, logs, metrics, backup) live on a shared `WorkloadController` interface. Kind-specific lifecycles are separate implementations, not flags inside one generic deployment path.

## 4. Desired-state reconciliation

- Every service has a **desired state** (`running` at revision N) and an **observed state** reported by the agent (`running` at revision M, `stopped`, `crashed`, `unknown`).
- The worker computes a diff and issues **operations**. Each one is a durable row (`operations`: id, service, kind, idempotency key, status, attempts, deadline) and is sent to the agent.
- Agent operations are idempotent and keyed by operation ID, so a replayed "start revision 12" is a no-op if revision 12 is already running.
- **Concurrency.** Each service row has a `resource_version` (already used for projects in M0) and an advisory lock per service, so two deployments, a restore and a restart can never interleave.
- The API reports requested and actual state separately. A deployment is complete only when the agent confirms it.

## 5. Executing deployment jobs safely

- Long-running work never blocks HTTP. The API writes the operation and returns `202` with an operation ID, and progress streams over SSE.
- **Queue.** Redis holds dispatch signals only. PostgreSQL holds the authoritative operation history, so losing Redis loses no work and the worker re-scans pending operations on start.
- **Leases.** Workers take a Redis lease per job (already used by the M0 maintenance worker), with timeouts and bounded concurrency.
- Destructive or non-idempotent steps (restore, world replace, delete) are **never retried automatically**.
- Customer builds run on **build nodes** through the agent (BuildKit), never on the control-plane host.

## 6. Persistent Minecraft worlds vs stateless apps

| | Stateless web app | Minecraft server |
|---|---|---|
| Storage | Image + optional mounted volume | Dedicated named volume, never the container layer |
| Rollout | Start new revision, health-check, then stop old | Single writer: stop, then start; no overlap |
| Rollback | Automatic to last healthy image digest | Never automatic for world data; restore from backup only |
| Move nodes | Reschedule freely | Only after the old instance is fenced/stopped and data is verified |
| Backup | Volume snapshot if present | Stopped-server backup first; live (`save-off`/`save-all`) later |

## 7. Multi-node networking without a redesign

- M0–M5 use per-node Docker networks only. Cross-node traffic isn't supported, and the UI never implies it is.
- From M6, each node gets a WireGuard interface and a private address from a control-plane-managed pool (`private_network_peers`). The agent applies peer configuration as just another reconciled resource, so no protocol change is needed.
- Backend Minecraft servers bind only to the private interface. Firewall rules allow the proxy's private IP only.

## 8. Tenant isolation and permissions (implemented in M0)

- Hierarchy is **Organisation → Project → Service**. Every tenant-owned row carries `organization_id` directly or through its project.
- **Every** query for tenant data filters by the organisation from the URL **and** checks the caller's membership (`orgSubject()`). A project ID from another organisation returns 404.
- Non-members get **404, not 403**, so organisation IDs can't be probed.
- RBAC is in `apps/api/src/rbac.ts`. Platform roles (`owner`, `admin`) sit above organisation roles (`org_admin`, `operator`, `developer`, `viewer`). Node management is platform-only. A developer can deploy but not reveal secrets or delete databases.
- Resource grants and groups are resolved by `apps/api/src/access.ts`. Minecraft routes that read or mutate a server use the scoped permission on that server; organisation admins and platform roles retain their administrative bypass. The legacy organisation Operator role does not, by itself, grant access to every Minecraft server.
- The UI receives a permission list for display only. The API enforces every check independently, and tests cover access that bypasses the UI.

## 9. Security baseline (M0)

- Argon2id passwords (m=64 MiB, t=3, p=2), with a minimum length of 12 and no composition rules.
- Opaque 256-bit session tokens in `HttpOnly; SameSite=Lax` cookies (`Secure` in production). Only SHA-256 hashes are stored.
- CSRF defence: state-changing requests must carry `x-arcten-csrf: 1` (forcing a CORS preflight, which is never granted) and a matching `Origin`.
- Per-IP login rate limiting in Redis (fails open with a logged warning), plus per-account lockout in PostgreSQL.
- One-time bootstrap token printed to the API console. There are no default credentials, and production refuses dev credentials and non-secure cookies.
- Audit log for authentication, project and member changes. Keys that look like secrets are redacted.
- Helmet security headers and correlation IDs on every response.

## Addendum (M2): web hosting

- **Builds run on the target node** with the docker CLI + BuildKit, from a fresh `git fetch` of the exact ref. No registry is needed for single-node services; multi-node placement (M6) will add one.
- **Edge:** one Traefik container per node (`arcten-edge`) with the file provider; the agent writes one JSON route file per service. Chosen over the Docker provider so containers never need extra labels or socket access.
- **Rollout:** start the new revision → wait for its health check → verify through the edge via a revision-unique probe host → switch the route → drain 2 s → stop the old one. A crash (restart count > 0) or failed check aborts and the old revision keeps serving.
- **Orchestration** lives in the worker as a state machine over the `deployments` table, one active deployment per service (unique partial index); newer queued deployments supersede older queued ones.

## Addendum (M3): Minecraft hosting

- **The node fetches jars**, never the control plane: the API only resolves upstream metadata (version → URL + checksum). Keeps large binaries off the control plane and lets nodes use a local mirror.
- **Console via container stdin + log follow**, not RCON: no extra open port or password, works for every server type, and survives the agent restarting (Docker keeps stdin open; the agent re-attaches and re-learns readiness from the log).
- **Lifecycle state** is observed from heartbeats (container state + "Done" line + status ping); operations only set transitional states that the worker folds back when they finish.
- **Backups** use the server's own save-off/save-all/save-on so a live world is consistent without stopping it.

## Addendum (M4): networks

- **One node per network for now:** members share a Docker bridge and reach each other by container name. Cross-node networks wait for WireGuard (M6) rather than exposing backend ports.
- **velocity.toml is generated, paper-global.yml is merged:** the proxy's routing must always match the database, while backend configs belong to the operator apart from the forwarding keys.
- **Changes apply by reload where possible:** join order, MOTD and backend membership use `velocity reload`, so players stay connected. Only secret rotation and per-server settings restart servers.
