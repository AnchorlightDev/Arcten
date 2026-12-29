# Running an Arcten node agent on Windows (via WSL2)

The Arcten node agent is **Linux-only** — it drives Docker Engine on Linux, uses
Linux file permissions, and installs as a systemd service. On a Windows machine
it runs inside a **WSL2 Linux distro** using **Docker Desktop's Linux engine**.

This is intended for **development and testing**. Production nodes should be
native Linux hosts — see [`../linux/install-agent.sh`](../linux/install-agent.sh).

> To run the **whole stack** (control plane + agent) on this Windows machine, see
> [`../all-in-one/deploy-windows.ps1`](../all-in-one/README.md#windows).

## Quick start

Open **PowerShell as Administrator** on the Windows machine and run:

```powershell
# 1. Set up Docker Desktop + WSL2 (may require a reboot — if so, re-run after).
.\install-agent.ps1

# 2. In Arcten: Nodes -> Add a node -> generate a token. Then enrol:
.\install-agent.ps1 -PanelUrl "http://172.16.18.10:3000" -EnrollToken "lse_..."
```

If this machine can't reach the gateway on port 8443, add `-Tunnel` to the second
command. The agent then connects through the panel's own address.

Leave the **Public IP** field blank in the Add-a-node dialog — Arcten detects it
automatically from where the agent connects.

## What the script does

1. Installs **WSL2** and an Ubuntu distro (default `Ubuntu-24.04`).
2. Installs **Docker Desktop** via `winget` (if not already present).
3. Enables **systemd** inside the distro if it isn't running (needed for the agent
   service). Only that distro restarts, so Docker Desktop and other containers keep going.
4. With `-PanelUrl`/`-EnrollToken`: installs **Node.js 22** and the Arcten agent
   inside WSL, then enrols the node over mutual TLS.

## Manual steps the script can't do for you

- **First Docker Desktop launch:** accept the terms, keep *Use the WSL 2 based
  engine* on, and turn on **Settings → Resources → WSL integration** for your
  distro so `docker` works inside WSL.
- **Reboot** once after WSL is first enabled, then re-run the script.

## Let Arcten place apps on it

Docker Desktop can't enforce disk limits, so Arcten won't place apps on the node until
Ubuntu has its own Docker with a suitable disk. After enrolling:

1. In Docker Desktop, open **Settings → Resources → WSL integration**, turn your distro
   off and apply. Containers in Docker Desktop stay there, but may restart.
2. Copy [`prepare-node-storage.sh`](../linux/prepare-node-storage.sh) to this machine and
   run it as root in the distro. The options are at the top of the file.

Ports published inside WSL normally can't be reached from other machines. To publish
websites, run a Cloudflare Tunnel connector inside the distro.

## Networking notes

- The **panel URL must be reachable from this machine** — use a LAN address
  (e.g. `http://172.16.18.10:3000`), not `localhost`.
- The agent dials the control plane's **gateway** (returned at enrolment) over
  mutual TLS; make sure that host:port is reachable through any firewall, or use
  `-Tunnel` to connect through the panel URL instead.
- For **public services** (e.g. a Minecraft server for players outside your LAN),
  set the node's Public IP to your external address and port-forward to this
  machine — a `172.16.x` address is only reachable on the local network.

## Uninstall

```powershell
wsl -d Ubuntu-24.04 -u root bash -c "systemctl disable --now arcten-agent; rm -rf /opt/arcten-agent /etc/systemd/system/arcten-agent.service /var/lib/arcten-agent"
```

Then revoke the node in Arcten (Nodes → the node → Remove).
