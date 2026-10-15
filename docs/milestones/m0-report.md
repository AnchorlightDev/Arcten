# Milestone 0 report: Architecture and Foundation

**Acceptance criterion:** *A fresh installation starts successfully, creates its first administrator and allows a user to log in and create a project.*
**Result: met.** Verified by automated browser tests against both the dev server and the production standalone build, on a freshly dropped database.

## Completed

- Monorepo, tooling and the ADR (TypeScript throughout; see ADR 0001 §1 for the switch from Go)
- PostgreSQL schema and a migration runner with an advisory lock
- Redis integration: login rate limiting, worker leases, health
- API (19 endpoints): setup, auth, sessions, organisations, overview, projects, members, invitations, audit
- RBAC with server-side enforcement and 404-on-foreign-tenant
- OpenAPI 3.1 contract generated from schemas, plus a generated client
- Web panel: setup, sign-in, invite acceptance, overview, projects, project detail, activity, settings (org, members, sessions), milestone pages; dark/light; mobile
- Maintenance worker; CLI `status` and `version`
- Docs, Dockerfile, Compose, CI workflow

## Tests executed

| Suite | Result | Environment |
|---|---|---|
| API unit (17) | ✅ pass | Node 22 |
| API integration (28) | ✅ pass | Real PostgreSQL 16 + Redis 7 |
| Playwright desktop (7) + mobile (1), axe WCAG 2.1 AA | ✅ 8/8 pass | `next dev` **and** `next start` standalone |
| Typecheck, all packages | ✅ | |
| Production builds: api, worker, cli, web | ✅ | |
| Docker image build / Compose boot | ❌ **not run** | Docker Hub was unreachable from the build sandbox (`registry-1.docker.io` 403). The CI `docker` job will be the first real run. |
| GitHub Actions workflow | ❌ **not run** | Written but not yet executed. Runs on first push. |

## Bugs found and fixed by the tests

1. The setup page raced two redirects after success. Fixed.
2. The panel retried 4xx responses for about 7 s before showing "No access". It now retries only network/5xx errors.
3. Sign-in events had no organisation, so admins couldn't see them. The org audit now includes member account events and excludes outsiders (with a test).
4. Colour contrast failed WCAG AA (subtle text, primary button, light-mode badges). Tokens fixed and enforced by axe in CI.

## Known issues / limitations

- Go module and Docker registry access were blocked in the sandbox. This has no effect on the shipped code.
- The brand mark is an interim placeholder and should be replaced with Anchorlight assets.
- See `docs/security.md` for gaps (MFA, OIDC, password reset, panel CSP and others).
- Archived project slugs can't be reused yet.

## Next: Milestone 1 (Node management)

Agent enrollment (one-time token → CSR → mTLS cert), gRPC stream, heartbeats, Docker runtime interface, node resource discovery, the scheduler, node dashboard, API tokens for the CLI, and panel CSP.
