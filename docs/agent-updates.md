# Agent auto-updates

Publish a signed agent release once, and every node updates itself: a canary first, then in batches. A node that can't come back healthy on the new version puts the old one back on its own, and the rollout pauses.

## One-time setup

1. **Create a signing key** on a trusted machine (keep the private key offline):
   ```sh
   pnpm --filter @arcten/cli exec tsx src/main.ts release keygen --out ~/arcten-keys
   ```
2. **Trust it:** Nodes → Agent updates → *Add key*, paste `arcten-release.pub`.
3. **Make sure nodes run under the launcher.** Nodes installed with 0.5.0 or later already do. For older nodes, re-run the installer once (`curl -fsSL <panel>/api/v1/agent/install.sh | sudo ARCTEN_URL=<panel> bash`). The node page says when an agent can't update itself.

Nodes pin the trusted keys when they enroll (or on their first connection if they have none). After that, a node only accepts a new key if it comes inside a release signed by a key it already trusts. So someone who takes over the panel still can't push code to your nodes without your private key.

## Releasing

```sh
pnpm --filter @arcten/agent build
pnpm --filter @arcten/cli exec tsx src/main.ts release pack \
  --key ~/arcten-keys/arcten-release.key --version 0.1.1 --channel stable --notes "What changed"
```

Upload the `.arcten-release.json` under Nodes → Agent updates → *Publish*. With **Roll out automatically** on (the default), it starts straight away.

### Publish from GitHub Releases

For public repositories, Arcten can import the signed package directly from a GitHub Release. Private releases can still use the upload flow above.

1. Create a protected GitHub Actions environment named `agent-release`. Restrict its deployment branches to `main` and add any required reviewers for your release policy.
2. Add the signing private key as an environment secret named `ARCTEN_AGENT_RELEASE_PRIVATE_KEY`. For example, with the GitHub CLI:
   ```sh
   gh secret set ARCTEN_AGENT_RELEASE_PRIVATE_KEY --env agent-release < ~/arcten-keys/arcten-release.key
   ```
   Keep the public key trusted under Nodes → Agent updates → *Trusted signing keys*.
3. When changing agent code or `packages/contracts/agent.proto`, bump `AGENT_VERSION` in `apps/agent/src/agent.ts` to a new SemVer version. The release job builds only after CI succeeds on `main`, signs the package, and creates `arcten-agent-<version>` with the package asset and source commit SHA in its notes. Reusing a published version fails; bump the version before merging another release.
4. In Nodes → Agent updates, paste the public release URL in the GitHub Release field and choose *Preview release*. Review the verified version, channel, signing key, asset, and notes, then choose *Import and publish*. Arcten verifies the package again as it imports it and applies the configured auto-rollout policy (or the checkbox override).

The workflow only runs for pushes to `main` that change agent code or its protocol. It does not import or roll out a release by itself. Private GitHub Releases are not fetched; download their package and use the existing upload control instead.

## What happens on each node

1. The control plane sends the signed package. The node checks the signature against its pinned keys and every file's sha256, and refuses anything older than or equal to what it runs.
2. It writes and syncs the verified files into a staging directory, then renames that directory into `<state>/releases/<version>/`. Rollback metadata and the active-version pointer are replaced atomically before the agent exits with code 75. systemd restarts the launcher, which starts the new version.
3. The new version must reconnect to the control plane within 120 s. If it can't, it restores the previous version and exits. If it can't even start, the launcher restores the previous version after 3 failed starts. The launcher only accepts rollback targets inside the agent's releases directory; an invalid saved target falls back to the installer copy.
4. Containers (web services, Minecraft servers) keep running throughout. They don't depend on the agent process.

## Rollouts

- **Canary first:** the least-loaded node goes first. Once it reconnects on the new version, the rest go in batches (25% of nodes by default).
- **Verification:** a node only counts as updated when it reconnects reporting the new version within the reconnect deadline (180 s by default).
- **Failure:** any failure pauses the rollout, with the reason shown. *Resume* retries failed nodes. A node is never offered a version it has already rolled back from.
- **Offline nodes** wait, and update when they come back while the rollout is still active.
- **Channels:** nodes on **beta** get beta and stable releases; **stable** nodes get stable only. *Hold at the current version* excludes a node from automatic rollouts. You can still update it from its page.
- **Newer releases:** a newer release supersedes an active rollout. *Withdraw* stops a release's rollout. Nodes already on it stay there until something newer is published.

Every key change, publish, rollout, pause, resume and withdrawal is in the audit log.
