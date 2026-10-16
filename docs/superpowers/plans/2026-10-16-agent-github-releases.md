# Agent GitHub Releases Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Build signed agent packages from successful agent changes on `main`, publish them as GitHub Releases, and let platform administrators import public releases into Lodestar.

**Architecture:** Add an agent-release job to existing CI. Add API helpers and admin routes that accept only canonical public GitHub release URLs, fetch and verify the package, preview its manifest, then publish through the existing `publishRelease` and rollout behavior. Add the preview/import controls to the existing Agent updates screen while retaining local package upload.

**Tech Stack:** GitHub Actions, pnpm, TypeScript, Fastify, Zod, Next.js, existing Ed25519 release format.

**Spec:** `docs/superpowers/specs/2026-10-16-agent-github-releases-design.md`

## Global Constraints

- “The repository's existing CI workflow uses `main`; references to `master` mean this configured primary branch.”
- “The signing key is supplied through a protected GitHub Actions environment secret named `LODESTAR_AGENT_RELEASE_PRIVATE_KEY`.”
- “This first version imports public GitHub Releases without a GitHub credential. Private releases continue to use the existing download-and-upload flow.”
- “Import remains a platform-admin action; pushes to `main` do not directly trigger production node updates.”
- Preserve the existing JSON upload endpoint, release format, trusted-key checks, rollout policy, and rollback behavior.
- Do not add dependencies.

## Review Focus

- A malformed, non-HTTPS, non-GitHub, or unexpected-path URL must be rejected before any outbound request.
- Redirects to hosts outside the explicit GitHub release asset allowlist must fail.
- Missing, multiple, oversized, or unreadable release assets must produce a clear error and no stored release.
- A package with a bad signature, unknown key, or mismatched bundle version must not be previewed as trusted or published.
- Repeated imports and releases with duplicate SemVer versions must preserve the existing duplicate-version response and not start a rollout.

---

## File Map

- `.github/workflows/ci.yml`: release job, gated on successful CI, main-branch push, and changed agent paths.
- `apps/api/src/github-releases.ts`: safe public release URL parsing and bounded GitHub asset download.
- `apps/api/src/routes/updates.ts`: admin-only preview and import endpoints that reuse current publish and rollout logic.
- `apps/web/src/app/(app)/nodes/updates/page.tsx`: release URL preview/import flow; retain file upload.
- `packages/contracts/openapi.json`, `packages/api-client/src/schema.d.ts`: generated route contract for the web client.
- `docs/agent-updates.md`: version bump, protected environment secret, GitHub Release, and import instructions.

## Task 1: Build and publish signed packages from `main`

**Files:**
- Modify: `.github/workflows/ci.yml`

**Interfaces:**
- Consumes: `apps/agent/src/agent.ts` embedded `AGENT_VERSION`; existing `pnpm --filter @lodestar/agent build`; CLI `release pack` command; GitHub environment secret `LODESTAR_AGENT_RELEASE_PRIVATE_KEY`.
- Produces: GitHub Release tagged `lodestar-agent-<AGENT_VERSION>` with `lodestar-agent-<AGENT_VERSION>.lodestar-release.json` and source commit SHA in notes.

- [x] Add a `release-agent` job that needs all existing CI jobs, runs only on pushes to `refs/heads/main`, and checks the pushed commit range for changes under `apps/agent/` or `packages/contracts/agent.proto`.
- [x] Configure the job with the `agent-release` environment, `contents: write`, pnpm 10, Node 22, and frozen-lockfile dependency installation. Skip the protected publishing job entirely when no relevant files changed.
- [x] Extract `AGENT_VERSION` from agent source, fail if it is empty or an existing `lodestar-agent-<version>` release tag exists, and build the agent.
- [x] Write `LODESTAR_AGENT_RELEASE_PRIVATE_KEY` to a runner-temporary file with mode `0600`; call CLI `release pack` with the extracted version, `stable` channel, source SHA notes, and deterministic output filename.
- [x] Create the GitHub Release and attach the package JSON. Ensure secrets are only available in the push job, never on pull requests.
- [x] Validate the workflow structure and run the local agent build command. Expected: job conditions and asset names are explicit; local build exits successfully.

## Task 2: Preview and import public GitHub Release assets

**Files:**
- Create: `apps/api/src/github-releases.ts`
- Modify: `apps/api/src/routes/updates.ts`
- Generated: `packages/contracts/openapi.json`, `packages/api-client/src/schema.d.ts`

**Interfaces:**
- Produces: `parsePublicReleaseUrl(input: string): { owner: string; repo: string; tag: string }` and a bounded release fetch returning `{ package: ReleasePackage; assetName: string; htmlUrl: string }`.
- Produces: platform-admin-only `POST /agent-releases/import-preview` and `POST /agent-releases/import` routes. Preview returns verified `version`, `channel`, `notes`, `keyId`, `assetName`, and `htmlUrl`. Import request carries `releaseUrl`, optional notes, and optional `rollout`; its response matches the existing upload route.
- Consumes: Task 1 tag and asset naming; existing `verifyPackage`, `publishRelease`, `startRollout`, trusted key settings, and audit conventions.

- [x] Implement strict parsing for canonical `https://github.com/<owner>/<repo>/releases/tag/<tag>` URLs; reject credentials, query strings, fragments, alternate hosts, and unexpected paths.
- [x] Resolve tags through fixed GitHub API URLs. Select exactly one `.lodestar-release.json` asset; stream with a 40 MiB cap, 15-second timeout, and redirect allowlist for GitHub release asset hosts.
- [x] Verify downloaded packages against configured trusted signing keys and confirm the bundle's embedded `AGENT_VERSION` matches the signed manifest before returning preview metadata; do not return package file contents from preview.
- [x] Add the preview route with platform-role authorization and typed responses. Map malformed URLs/packages to 400, missing assets/releases to 404, duplicate releases to 409, and GitHub/network failures to 502.
- [x] Add the import route with platform-role authorization. Re-fetch and verify the asset, publish through `publishRelease`, preserve audit logging, and apply the existing auto-rollout setting unless request `rollout` overrides it.
- [x] Regenerate OpenAPI and the typed API client. Run the API typecheck and OpenAPI generation. Expected: generated types expose both routes and the API typecheck exits successfully.

## Task 3: Add the admin import flow and operator guide

**Files:**
- Modify: `apps/web/src/app/(app)/nodes/updates/page.tsx`
- Modify: `docs/agent-updates.md`
- Consumes: Task 2 preview/import contracts.

- [x] Add a GitHub Release URL field to the existing publish panel and a Preview action that calls `POST /agent-releases/import-preview`.
- [x] Show the verified version, channel, signing key ID, package asset, and release notes before publishing. Display import errors inline and keep the URL editable.
- [x] Add an Import and publish action that calls `POST /agent-releases/import` with the release URL, optional notes, and rollout checkbox. Reuse current reload behavior and success/error presentation.
- [x] Keep local file upload working unchanged and make both inputs available to platform administrators.
- [x] Update the guide with the `agent-release` environment setup, key secret provisioning, required SemVer bump, public-release import steps, and private-release upload fallback.
- [x] Run the web typecheck and `git diff --check`. Expected: generated client calls typecheck, manual upload remains present, and no whitespace errors are reported.
