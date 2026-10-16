# Running a Lodestar agent on Windows (via WSL2)

The Lodestar agent is **Linux-only** — it drives Docker Engine on Linux, uses
Linux file permissions, and installs as a systemd service. On a Windows machine
it runs inside a **WSL2 Linux distro** using **Docker Desktop's Linux engine**.

This is intended for **development and testing**. Production nodes should be
native Linux hosts — see [`../linux/install-agent.sh`](../linux/install-agent.sh).

## Quick start

Open **PowerShell as Administrator** on the Windows machine and run:

```powershell
# 1. Set up Docker Desktop + WSL2 (may require a reboot — if so, re-run after).
.\install-agent.ps1

# 2. In Lodestar: Nodes -> Add a node -> generate a token. Then enrol:
.\install-agent.ps1 -PanelUrl "http://172.16.18.10:3000" -EnrollToken "lse_..."
```

Leave the **Public IP** field blank in the Add-a-node dialog — Lodestar detects it
automatically from where the agent connects.

## What the script does

1. Installs **WSL2** and an Ubuntu distro (default `Ubuntu-24.04`).
2. Installs **Docker Desktop** via `winget` (if not already present).
3. Enables **systemd** inside the distro (needed for the agent service).
4. With `-PanelUrl`/`-EnrollToken`: installs **Node.js 22** and the Lodestar agent
   inside WSL, then enrols the node over mutual TLS.

## Manual steps the script can't do for you

- **First Docker Desktop launch:** accept the terms, keep *Use the WSL 2 based
  engine* on, and turn on **Settings → Resources → WSL integration** for your
  distro so `docker` works inside WSL.
- **Reboot** once after WSL is first enabled, then re-run the script.

## Networking notes

- The **panel URL must be reachable from this machine** — use a LAN address
  (e.g. `http://172.16.18.10:3000`), not `localhost`.
- The agent dials the control plane's **gateway** (returned at enrolment) over
  mutual TLS; make sure that host:port is reachable through any firewall.
- For **public services** (e.g. a Minecraft server for players outside your LAN),
  set the node's Public IP to your external address and port-forward to this
  machine — a `172.16.x` address is only reachable on the local network.

## Uninstall

```powershell
wsl -d Ubuntu-24.04 -u root bash -c "systemctl disable --now lodestar-agent; rm -rf /opt/lodestar-agent /etc/systemd/system/lodestar-agent.service /var/lib/lodestar-agent"
```

Then revoke the node in Lodestar (Nodes → the node → Remove).
