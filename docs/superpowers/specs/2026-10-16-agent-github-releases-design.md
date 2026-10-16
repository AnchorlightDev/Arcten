# Agent releases from GitHub

## Intent

Build each agent release from the repository's `main` branch, publish the signed package as a GitHub Release asset, and let a platform administrator import that asset into Lodestar. Lodestar remains responsible for signature verification, release storage, staged rollout, health checks, and rollback.

The repository's existing CI workflow uses `main`; references to `master` mean this configured primary branch.

## Goals

- A push to `main` that changes agent code or its protocol can produce a versioned GitHub Release after CI succeeds.
- The release asset is the existing `lodestar-release/1` package, signed with the existing Ed25519 release key.
- A platform administrator can import a GitHub Release URL from Nodes → Agent updates.
- Lodestar verifies the package using its already-trusted keys and then follows the existing publication and rollout behavior.
- The source commit SHA and release notes remain visible for traceability.
- The existing local package upload remains available as a fallback.

## Release build

Extend the GitHub Actions CI workflow with an agent release job that runs only after all existing CI jobs succeed, for pushes to `main` that change `apps/agent/**` or `packages/contracts/agent.proto`. It checks out the pushed commit, builds `@lodestar/agent`, and packs the build with `@lodestar/cli`.

The release version comes from the agent bundle's embedded `AGENT_VERSION`. A release commit must bump that value to a new SemVer version; the existing release packer already checks that the package version matches the bundle. The workflow uses a tag such as `lodestar-agent-<version>`, and includes the source commit SHA in release notes. If the tag already exists or the signing secret is missing, the job fails without creating a release.

The signing key is supplied through a protected GitHub Actions environment secret named `LODESTAR_AGENT_RELEASE_PRIVATE_KEY`. The workflow writes it to a temporary file with restrictive permissions for packaging and does not print it or include it in the release asset. The GitHub token is limited to `contents: write` for creating the release. Pull requests never receive the signing secret or run the release job.

## Lodestar import

Add a GitHub Release URL input to the existing Publish a release panel. An API preview endpoint accepts only canonical HTTPS GitHub release URLs, resolves the release through GitHub's public release API, fetches the matching `.lodestar-release.json` asset, and verifies its signature against configured trusted keys before returning package details for confirmation. The import endpoint fetches and verifies the asset again, then publishes it. URL parsing accepts only `github.com/<owner>/<repo>/releases/tag/<tag>`; downloads use fixed GitHub API endpoints and allowlisted release asset hosts, with timeouts and a 40 MiB maximum package size.

The imported package then uses the same `publishRelease` verification, duplicate-version handling, audit logging, and rollout policy as an uploaded package. The UI previews the package version, channel, notes, and source commit before the administrator submits it. The existing auto-rollout preference determines whether publishing immediately starts the canary rollout.

This first version imports public GitHub Releases without a GitHub credential. Private releases continue to use the existing download-and-upload flow. Import remains a platform-admin action; pushes to `main` do not directly trigger production node updates.

## Security and compatibility

- Nodes continue to receive packages from Lodestar and verify the signed manifest and file hashes as they do today; nodes do not clone GitHub repositories.
- An imported package is never trusted based on its URL or GitHub account. Lodestar accepts it only when its Ed25519 signature matches a configured trusted key.
- Release URL parsing rejects non-HTTPS URLs, non-GitHub hosts, unexpected URL paths, and redirects outside the allowlisted release asset hosts.
- The existing JSON upload path and API response remain compatible.
- Version ordering stays SemVer-based. The Git commit SHA is metadata, not the update version.

## Out of scope

- Automatically importing or rolling out every push without an administrator action.
- Importing private GitHub Releases through a stored GitHub credential.
- Direct GitHub downloads or `git pull` on Lodestar nodes.
- Changing the agent release format, trust model, canary policy, or rollback behavior.

## Acceptance criteria

1. A successful `main` push with agent changes, after all current CI jobs succeed, builds a package from that exact commit and creates a GitHub Release asset with the expected version and commit SHA.
2. A push that does not change agent code does not publish an agent release; pull requests never access the signing secret.
3. A platform administrator can import a public GitHub Release URL and see the parsed release details before publishing.
4. Valid trusted packages import and use existing auto-rollout behavior; invalid signatures, malformed URLs, duplicate versions, missing assets, oversized downloads, and unreachable GitHub return clear errors and create no release.
5. Existing local package upload continues to work.
6. The API and web typechecks pass, and the GitHub Actions workflow parses successfully.
