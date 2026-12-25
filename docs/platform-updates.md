# Control-plane updates

Platform administrators can track a public or GitHub-App-accessible Arcten repository from **Settings → Platform updates**. The API checks the selected branch, records its latest commit, and can import agent releases only after verifying them against the configured release-signing keys. A platform administrator schedules the exact commit; the control plane itself never receives Docker or host-shell access.

The host updater runs outside the containers. It polls the authenticated `/api/v1/updater/claim` endpoint, refuses to run when the managed checkout has local changes, fetches the selected branch, confirms the scheduled commit is an ancestor of that branch, checks out that commit, and runs `upgrade-control-plane.sh`. That script validates Compose configuration, builds or pulls the API/worker/web/provider-runner images, creates a control-plane backup, runs migrations through API startup, and advances the stack only after API health passes. It then checks worker and web readiness. Source builds only rebuild the apps whose files changed; an app that is unchanged keeps running and isn't restarted (the web container always restarts, to show the new commit). The updater reports its bounded log tail and result to the API. Successful control-plane updates can trigger the existing signed agent-release rollout flow.

## Automatic updates

Turn on **Update automatically** under *Tracking* and choose a maintenance window (for example 02:00–05:00 in `Australia/Sydney`). Set the same start and end time to update as soon as a commit is found.

- When a check finds a new commit on the tracked branch, Arcten schedules an update for the next time the window opens. A newer commit replaces the commit of an automatic update that hasn't started yet. Set *Check every* to 5 or 15 minutes for faster pick-up.
- Automatic updates only start inside the window. If the updater was offline when one became due, it waits for the next window.
- A commit whose update failed (or that you cancelled) isn't retried. The next new commit is scheduled as normal. Scheduling an update by hand replaces a pending automatic one.
- Turning automatic updates off cancels any automatic update that hasn't started.

### Automatic agent releases

`install.sh` creates an agent release key on the control-plane host (`/etc/arcten/agent-release.key`, readable by root and the `arcten` account only) and adds its public half to the trusted release keys. Each build stamps the agent with a version from `deploy/docker/agent-version.sh`: `<AGENT_VERSION with patch + 1>-auto.<time of the last commit that changed agent code>`. That version only moves when agent code, the protocol or the lockfile changes, and a hand-bumped `AGENT_VERSION` still sorts above it.

After a successful update the host updater runs `deploy/docker/publish-agent-release.sh`. It signs the agent bundle the new API serves (in a throwaway, network-less container, with the key fed over stdin) and publishes it through the updater token. The panel verifies it against the trusted keys like any uploaded release, and the update then rolls it out to nodes (canary first). An already-published version is skipped, so rebuilding the panel alone doesn't create an agent release. A failed agent release is recorded in the run log and doesn't undo the control-plane update.

Nodes pin release keys when they first connect without any. After the host key is created, restart each node's agent once (re-run the agent installer) so it pins the key. A node that already pinned a different key only accepts the host key through a release signed by a key it trusts, with the host key in `addTrustedKeys`.

Signing on the host means root on the control-plane host can publish agent code. A compromise of the panel or its containers still can't. For an offline-key policy, delete the host key and publish releases by hand as described in [agent updates](agent-updates.md).

## Published control-plane images

Stable `vMAJOR.MINOR.PATCH` tags run the full CI, end-to-end, and container-scan gates before publishing versioned API, worker, web, and provider-runner images to GitHub Container Registry (GHCR). The tag must match the root `package.json` version. Each image includes OCI source, revision, and version labels plus BuildKit SBOM and provenance attestations. GHCR packages may be private by default: make the four packages public for unauthenticated production pulls, or authenticate the Docker host to GHCR before using them.

The existing source-build update path remains the default. To pull published images instead, configure `ARCTEN_UPDATE_SOURCE=published` in the environment used by the host updater (for example `/etc/arcten/updater.env`) and run the normal panel-scheduled update. The updater derives the image version from the checked-out commit, pulls all four images before changing the stack, then keeps the same pre-update backup and API/worker/web health gates. The matching version tag must already exist in GHCR; a missing image stops the update before the backup or running services are changed. Pinning the exact package version in the repository commit makes the selected update reproducible.

## Install the host timer

The included unit files use `/opt/arcten` and the `arcten` service account. Install them from the managed checkout on the Docker host after creating an updater token in the panel:

```sh
sudo install -d -o root -g arcten -m 0750 /etc/arcten
sudo install -o root -g arcten -m 0640 /dev/null /etc/arcten/updater.token
sudoedit /etc/arcten/updater.token
sudo install -o root -g root -m 0644 deploy/docker/arcten-updater.service /etc/systemd/system/
sudo install -o root -g root -m 0644 deploy/docker/arcten-updater.timer /etc/systemd/system/
sudo install -o root -g root -m 0644 /dev/null /etc/arcten/updater.env
sudoedit /etc/arcten/updater.env
```

Put the one-time token shown by the panel in `/etc/arcten/updater.token`, with no extra text. Set `ARCTEN_UPDATER_API_URL` in `/etc/arcten/updater.env` to the public panel origin, for example `https://arcten.example.com` (the script appends `/api/v1`). Keep the environment file readable only by root and the `arcten` group. Confirm that `arcten` can use Docker and that the checkout has an `origin` remote. Then enable the timer:

```sh
sudo chown root:arcten /etc/arcten/updater.env /etc/arcten/updater.token
sudo chmod 0640 /etc/arcten/updater.env /etc/arcten/updater.token
sudo systemctl daemon-reload
sudo systemctl enable --now arcten-updater.timer
sudo systemctl start arcten-updater.service
sudo systemctl status arcten-updater.timer
```

For a checkout outside `/opt/arcten`, set `ARCTEN_UPDATER_REPO_DIR` and `ARCTEN_UPGRADE_SCRIPT` in the environment file and edit the unit's `WorkingDirectory`, `ExecStart`, and `ReadWritePaths` to match. The timer polls once per minute; the panel marks the updater online after a successful authenticated poll.

## Recovery and limits

Every attempted deployment creates a pre-upgrade backup in `deploy/docker/backups` unless `ARCTEN_UPDATE_BACKUP_DIR` overrides it. The backup contains PostgreSQL data and the control-plane data directory. Copy it off the host as part of the installation's disaster-recovery plan. A failed health gate stops before worker/web replacement when API health fails; failed worker or web readiness is reported as a failed run with the backup retained. Updates do not automatically roll database migrations back or restore the backup, because that could discard writes made after startup. Review the run log and follow the documented restore procedure if recovery is needed. Schedule production updates during a maintenance window and retain a separately tested backup.

The updater does not verify arbitrary changes to the host, Docker daemon, or external reverse proxy. It requires outbound HTTPS to GitHub and the Arcten panel, a clean managed Git checkout, `curl`, `jq`, `git`, `flock`, Docker Compose, and enough disk space for image builds and a backup. Automatic agent rollout follows the existing canary/batch policy and can be managed separately from the control-plane update.
