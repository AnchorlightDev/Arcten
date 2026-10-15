# Milestone 2 report: Web hosting

**Acceptance criterion:** *A web application is deployed from Git to a node, served on its domain, updated without downtime, and rolled back when an update fails.*
**Result: met** (HTTP; HTTPS and GitHub need real-world infrastructure, see below). Automated end to end in `tests/e2e/specs/03-services.spec.ts` against a real agent, real Docker 29.8 and a real Traefik edge.

## Completed

- **Services:** create from a Git URL (public, or private via GitHub App), Dockerfile path and context, port, health check, CPU/memory limits, placement through the M1 scheduler (reservations and port allocations are now populated).
- **Builds on the node:** fresh fetch of the exact commit, BuildKit build, logs streamed live to the panel. Build-time variables become build args.
- **Zero-downtime rollout:** new revision starts → health check → verified through the edge with a revision-unique probe host → route switch → 2 s drain → old revision stopped.
- **Failure safety:** a crashing or unhealthy revision is detected (restart count, or health timeout), removed, and the previous revision keeps serving. The panel says "Nothing changed for users".
- **Rollback** re-runs an old revision exactly: same image, same env snapshot. **Redeploy** uses the same image with current env.
- **Edge:** one Traefik container per node, one route file per service, automatic Let's Encrypt when an email is set, redirect domains.
- **Environment variables:** encrypted, secret values write-only with audited reveal, build-time flag (never for secrets), injected only at dispatch.
- **GitHub App:** install flow, short-lived installation tokens, verified + deduplicated webhooks, push-to-deploy for the tracked branch.
- **Panel:** services list, create form, service page with 6 tabs, live logs, org deployments feed, integrations settings.

## Tests executed

| Suite | Result | Environment |
|---|---|---|
| API unit + integration (93) | ✅ pass | Real PostgreSQL + Redis, real gRPC/mTLS agent sessions. Includes secret-leak checks across DB, operations, logs and audit, webhook signature/dedupe, GitHub token flow against a mock GitHub API |
| Agent unit (13) | ✅ pass | |
| Agent real-Docker workload tests (5) | ✅ pass | Build, health-gated swap, edge routing, crash → previous kept |
| Playwright (18: 7 M0 + 5 nodes + 5 services + 1 mobile) | ✅ 18/18 | Fresh DB, real agent, real Docker, real Traefik |

### Verified by hand

- **Rollout under load:** 6,839 requests during an update, **0 failures**. (The e2e test asserts 0 failures too.)
- **Deploy time:** git push → live in about 5–7 s for the fixture app.
- **Worker restart** mid-queue: queued deployments resumed.
- **Secrets:** grepped the database, operations, operation logs, audit and API logs for a known secret value: no hits.

## Not verified (needs real-world infrastructure)

- **Let's Encrypt HTTPS:** the configuration is generated and unit-tested, but the sandbox has no public IP or DNS, so no certificate was issued.
- **GitHub App against real GitHub:** tested against a mock of the GitHub API with real RS256 JWTs and real HMAC signatures. Try it with a real App before relying on it.
- **Docker images / Compose:** still not built here (Docker Hub unreachable from the sandbox).

## Bugs found and fixed

1. **Bad Gateway during rollout:** the edge check hit the old route; fixed with a revision-unique probe host plus drain (20 failures → 0).
2. **Crash detection took 60 s** because the restart policy kept restarting; now detected from restart count in seconds.
3. **BuildKit progress shown as errors:** build output is now labelled as normal output.
4. **Stale edge mount after re-enrolling** an agent with a new state directory: routes never applied. Fixed (fingerprint includes the state dir).
5. **Log timestamp contrast** below WCAG AA; fixed.

## Known issues / limitations

- Single-node services only; multi-node placement and a registry come with M6.
- API tokens for the CLI, password reset, panel CSP and reusing archived project slugs moved to M3.
- Builds use the node's Docker; heavy builds share resources with running services.

## Next: Milestone 3 (Minecraft hosting)
