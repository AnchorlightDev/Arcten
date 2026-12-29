# Updating a production install

The control plane runs from a Git checkout (default `/opt/arcten`) owned by the `arcten` account. Updates rebuild the API, worker, web and provider-runner images from that checkout; `.env`, keys and data are kept.

## Manual update (SSH)

1. Push your changes to the tracked branch (for example `staging`).
2. On the control-plane host:

   ```bash
   sudo -v
   cd /opt/arcten
   sudo -u arcten git fetch origin
   sudo -u arcten git checkout -B staging origin/staging   # works even after the host updater left a detached checkout
   sudo bash install.sh             # rebuilds and restarts in the background (only changed apps are rebuilt)
   ```

   Follow progress with `sudo tail -f /var/log/arcten-install.log`. The log is cleared each time `install.sh` starts.
   The build cache is kept between runs. To rebuild everything from scratch, use `sudo ARCTEN_CLEAN_BUILD=1 bash install.sh`.
3. Check the images. Only apps changed by the update get a new image, so an older date is normal for the others:

   ```bash
   sudo docker images --format '{{.Repository}}\t{{.CreatedSince}}' | grep arcten-
   ```

   If an app you changed is still old, the build failed. Rebuild one image directly to see the error, for example the web app:

   ```bash
   sudo docker compose -f deploy/docker/compose.yml --env-file deploy/docker/.env --progress=plain build web 2>&1 | tee ~/web-build.log | tail -60
   ```

4. When agent code or `packages/contracts/agent.proto` changed, update each node agent. Running the installer without an enrolment token keeps the node's identity:

   ```bash
   curl -fsSL https://<panel>/api/v1/agent/install.sh | sudo ARCTEN_URL=https://<panel> bash
   ```

   The installer also keeps the way the node connects. It doesn't pick up a changed `ARCTEN_AGENT_GATEWAY_ADDRESS`, so a node with an old or wrong address stays offline after an update. `arcten-agent status` shows the address it uses. To fix it, do one of these:

   - **Connect through the panel's own address**, which needs no gateway port. Add `ARCTEN_TUNNEL=1` to the command above, after `sudo`. `ARCTEN_TUNNEL=0` switches back.
   - **Change the gateway address**: edit `gatewayAddress` in `/var/lib/arcten-agent/node.json`, then run `sudo systemctl restart arcten-agent`. A node on the control-plane host itself can use `127.0.0.1:8443`; other nodes can't.

## Panel update (self-updater)

After the one-time host setup in [Control-plane updates](platform-updates.md), a platform administrator schedules a commit from **Platform updates**. The host updater pulls it, creates an encrypted backup (set `ARCTEN_AGE_RECIPIENT` in `/etc/arcten/updater.env` so it never waits for a passphrase), rebuilds and switches over after the API passes its health check. The self-updater updates the control plane only; node agents still need step 4 above until signed agent releases are configured.

## Servers at a hosting provider show "unknown"

The Minecraft page says why. If it says Arcten's provider service isn't running, look at that service on the
control-plane host. The first line shows whether it runs, the second its latest messages:

```bash
cd /opt/arcten
sudo docker compose -f deploy/docker/compose.yml --env-file deploy/docker/.env ps -a provider-runner
sudo docker compose -f deploy/docker/compose.yml --env-file deploy/docker/.env logs --tail 50 provider-runner
```

Start it, and see the error if it can't start, with:

```bash
sudo docker compose -f deploy/docker/compose.yml --env-file deploy/docker/.env up -d --build --no-deps provider-runner
```

A panel update carries on when only this service fails, so look for "provider-runner isn't ready" in the update's
log under **Platform updates**. The service needs to reach the npm registry on its first start.

If its messages say `EACCES: permission denied`, its data folder belongs to the user number of an older image.
Updates repair this by themselves. To repair it by hand, without losing the saved sign-in:

```bash
sudo docker run --rm --user root --network none --volumes-from arcten-provider-runner-1 --entrypoint sh ghcr.io/anchorlightdev/arcten-provider-runner:0.1.0 -c 'chown -R arcten:arcten /data /run/arcten-providers'
sudo docker restart arcten-provider-runner-1
```

## Storage prerequisites for nodes

Minecraft servers, persistent volumes and Docker disk limits require `/var/lib/docker` and `/var/lib/arcten-agent` on XFS mounted with `prjquota`, Docker using the `overlay2` driver (`"features": { "containerd-snapshotter": false }` on Docker 29+), and the Docker Buildx plugin. After moving these directories, restart `arcten-volume-quota` and then `arcten-agent` so the node reports its new capabilities. Add `RequiresMountsFor=` drop-ins for `docker`, `arcten-agent` and `arcten-volume-quota` so they wait for the mounts at boot. See [Storage quotas](storage-quotas.md).
