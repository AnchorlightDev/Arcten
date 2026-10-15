# Milestone 1 report: Node management

**Acceptance criterion:** *A real Linux node registers with Lodestar, reports resources and executes authorised lifecycle operations.*
**Result: met.** A real Ubuntu 24.04 host running Docker 29.8 enrolled through the panel's wizard, connected over mutual TLS, reported CPU, memory, disk, network and its containers, and ran stop, start, restart and runtime-check operations against real containers. Automated in `tests/e2e/specs/02-nodes.spec.ts`.

## Completed

- **PKI:** an internal CA whose key is encrypted at rest under a master key kept outside the database. Node certificates are bound to node IDs, last 30 days and rotate automatically.
- **Enrollment:** one-time, hashed, expiring tokens. The key is generated on the node and only a CSR is sent. Duplicate names are refused.
- **Agent gateway:** a gRPC bidirectional stream over mTLS. Serial-number revocation is checked on every connection, and revocation or removal closes live streams. A newer connection supersedes an older one. Work is signalled through Redis, with a 5 s sweep as a safety net.
- **Agent:** a single-file bundle with a dependency-free Docker client. It sends heartbeats with metrics and container inventory, runs allowlisted operations, re-checks the managed label itself, keeps a replay journal, runs operations on the same container strictly in order, reconnects with backoff, and exits with code 3 on revocation.
- **Nodes API (12 endpoints):** enrollment, list and detail, update (optimistic concurrency), metrics window, operations with idempotency keys, revoke, remove, scheduler explain.
- **Scheduler:** allocatable capacity, an explicit overcommit policy, labels, role preference, port collisions per protocol, and explanations for every node.
- **Worker:** marks silent nodes offline (never "stopped"), times out operations, and keeps 24 hours of metrics.
- **Panel:** nodes list, add-node wizard with live join status, node detail (capacity, 4 charts with hover, containers with actions, operations, facts, certificates), maintenance, drain, rotate, revoke, remove, placement check, and an offline banner.
- **Installer:** downloads the agent, verifies its checksum, creates a dedicated user, and installs a hardened systemd unit.

## Tests executed

| Suite | Result | Environment |
|---|---|---|
| API unit + integration (70) | ✅ pass | Real PostgreSQL + Redis. Includes 13 tests with a **real agent ↔ real gateway over gRPC mTLS** |
| Agent unit (7) | ✅ pass | |
| Scheduler unit (12, part of the 70) | ✅ pass | |
| Playwright (13: 7 M0 + 5 nodes + 1 mobile) | ✅ 13/13 | Fresh DB, **real agent on real Docker 29.8** |
| Installer | ✅ partial | Ran for real against the control plane: user creation, download + SHA-256 check, enrollment, wrapper, file modes. **systemd steps not run.** The sandbox has no systemd. |
| Docker images / Compose | ❌ not run | Docker Hub is unreachable from the sandbox (unchanged since M0). |

### Scenarios verified by hand on the real host

- Killed the agent with SIGKILL. The node showed **Offline** within 2 s, both containers kept running, and the panel showed last-known values with an explanation.
- Queued a restart while the node was offline. It ran on reconnect (1 attempt), and the container restarted.
- A token reused for a second enrollment was refused. Starting a second node as an unprivileged `lodestar-agent` user worked.

## Bugs found and fixed

1. **Enrollment FK ordering:** the token referenced the node before the node existed, causing a 500. Fixed, and the transaction rolled back cleanly so the token wasn't burnt.
2. **Redis subscriber never connected:** `duplicate()` inherited `lazyConnect`, so operations stayed queued. Fixed, and a sweep was added so a lost signal can't strand work.
3. **Concurrent operations reordered:** stop, start and restart delivered together finished out of order, leaving the container stopped on real Docker. The agent now runs operations on the same container strictly in order, with a test for it.
4. **Org audit leak:** platform events by members appeared in org activity. The org view is now scoped to member auth events only.

## Known issues / limitations

- Nodes need Node.js 22+ on the host. A single-file executable is planned.
- Drain doesn't move anything yet, because no Lodestar services exist until M2. The panel says so.
- Docker group membership is root-equivalent (documented). Rootless Docker is planned.
- Reservations and port allocations exist in the schema and scheduler but are only populated from M2.
- API tokens for the CLI, password reset and panel CSP moved to M2.

## Next: Milestone 2 (Web hosting)

Services and deployments on top of the scheduler and agent: GitHub App, BuildKit builds on build nodes, image digests, health-gated rollout, Traefik routing, domains and HTTPS, environment variables, logs, rollback. Plus API tokens and the CLI `login`.
