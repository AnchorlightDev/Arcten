# Agent auto-updates

Publish a signed agent release once, and every node updates itself: a canary first, then in batches. A node that can't come back healthy on the new version puts the old one back on its own, and the rollout pauses.

## One-time setup

1. **Create a signing key** on a trusted machine (keep the private key offline):
   ```sh
   pnpm --filter @lodestar/cli exec tsx src/main.ts release keygen --out ~/lodestar-keys
   ```
2. **Trust it:** Nodes → Agent updates → *Add key*, paste `lodestar-release.pub`.
3. **Make sure nodes run under the launcher.** Nodes installed with 0.5.0 or later already do. For older nodes, re-run the installer once (`curl -fsSL <panel>/api/v1/agent/install.sh | sudo LODESTAR_URL=<panel> bash`). The node page says when an agent can't update itself.

Nodes pin the trusted keys when they enroll (or on their first connection if they have none). After that, a node only accepts a new key if it comes inside a release signed by a key it already trusts. So someone who takes over the panel still can't push code to your nodes without your private key.

## Releasing

```sh
pnpm --filter @lodestar/agent build
pnpm --filter @lodestar/cli exec tsx src/main.ts release pack \
  --key ~/lodestar-keys/lodestar-release.key --version 0.5.1 --channel stable --notes "What changed"
```

Upload the `.lodestar-release.json` under Nodes → Agent updates → *Publish*. With **Roll out automatically** on (the default), it starts straight away.

## What happens on each node

1. The control plane sends the signed package. The node checks the signature against its pinned keys and every file's sha256, and refuses anything older than or equal to what it runs.
2. It writes the files to `<state>/releases/<version>/`, points `releases/current` at them, and exits with code 75. systemd restarts the launcher, which starts the new version.
3. The new version must reconnect to the control plane within 120 s. If it can't, it restores the previous version and exits. If it can't even start, the launcher restores the previous version after 3 failed starts.
4. Containers (web services, Minecraft servers) keep running throughout. They don't depend on the agent process.

## Rollouts

- **Canary first:** the least-loaded node goes first. Once it reconnects on the new version, the rest go in batches (25% of nodes by default).
- **Verification:** a node only counts as updated when it reconnects reporting the new version within the reconnect deadline (180 s by default).
- **Failure:** any failure pauses the rollout, with the reason shown. *Resume* retries failed nodes. A node is never offered a version it has already rolled back from.
- **Offline nodes** wait, and update when they come back while the rollout is still active.
- **Channels:** nodes on **beta** get beta and stable releases; **stable** nodes get stable only. *Hold at the current version* excludes a node from automatic rollouts. You can still update it from its page.
- **Newer releases:** a newer release supersedes an active rollout. *Withdraw* stops a release's rollout. Nodes already on it stay there until something newer is published.

Every key change, publish, rollout, pause, resume and withdrawal is in the audit log.
