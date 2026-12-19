#Requires -RunAsAdministrator
<#
.SYNOPSIS
  Prepare a Windows machine to run a Arcten agent, and (optionally) install and
  enrol it.

.DESCRIPTION
  The Arcten agent is Linux-only: it drives Docker Engine on Linux and installs
  as a systemd service. On Windows it therefore runs inside a WSL2 Linux distro
  using Docker Desktop's Linux engine. This script:

    1. Installs WSL2 and an Ubuntu distro (if missing).
    2. Installs Docker Desktop (via winget, if missing).
    3. Turns on systemd inside the distro (the agent installs as a service).
    4. If given -PanelUrl and -EnrollToken, installs Node.js 22 and the agent
       inside WSL and enrols the node.

  This path is intended for development and testing. Production nodes should be
  native Linux hosts (see deploy/linux/install-agent.sh).

.PARAMETER PanelUrl
  Your Arcten panel URL, reachable from this machine, e.g. http://172.16.18.10:3000

.PARAMETER EnrollToken
  A one-time enrollment token from Arcten -> Nodes -> Add a node.

.PARAMETER Distro
  WSL distro to use (default: Ubuntu-24.04).

.EXAMPLE
  # Step 1 - set up Docker Desktop + WSL2 (may require a reboot, then re-run):
  .\install-agent.ps1

  # Step 2 - once Docker Desktop is running with WSL integration on, enrol:
  .\install-agent.ps1 -PanelUrl "http://172.16.18.10:3000" -EnrollToken "lse_..."
#>
param(
  [string]$PanelUrl,
  [string]$EnrollToken,
  [string]$Distro = "Ubuntu-24.04"
)
$ErrorActionPreference = "Stop"
function Info($m) { Write-Host "==> $m" -ForegroundColor Cyan }
function Warn($m) { Write-Host "Warning: $m" -ForegroundColor Yellow }

# 1. WSL2 + distro ----------------------------------------------------------------
if (-not (Get-Command wsl.exe -ErrorAction SilentlyContinue)) {
  throw "wsl.exe not found. This needs Windows 10 2004+ or Windows 11."
}
$installed = ((wsl.exe -l -q) 2>$null) -join "`n"
if ($installed -notmatch [regex]::Escape($Distro)) {
  Info "Installing WSL2 and $Distro ..."
  wsl.exe --install -d $Distro
  Warn "If WSL was just enabled for the first time, REBOOT Windows, then run this script again."
} else {
  Info "WSL distro $Distro is already installed."
}
wsl.exe --set-default-version 2 | Out-Null

# 2. Docker Desktop ---------------------------------------------------------------
if (-not (Get-Command docker.exe -ErrorAction SilentlyContinue)) {
  if (Get-Command winget.exe -ErrorAction SilentlyContinue) {
    Info "Installing Docker Desktop via winget ..."
    winget install -e --id Docker.DockerDesktop --accept-source-agreements --accept-package-agreements
  } else {
    Warn "winget not found. Install Docker Desktop manually: https://www.docker.com/products/docker-desktop/"
  }
  Warn "After installing: launch Docker Desktop once, accept the terms, keep 'Use the WSL 2 based engine' ON, and enable WSL integration for $Distro (Settings -> Resources -> WSL integration)."
} else {
  Info "Docker CLI is available on Windows."
}

# 3. systemd inside WSL -----------------------------------------------------------
Info "Enabling systemd inside $Distro ..."
wsl.exe -d $Distro -u root bash -c "printf '[boot]\nsystemd=true\n' > /etc/wsl.conf"
wsl.exe --shutdown

# 4. Install + enrol the agent inside WSL -----------------------------------------
if ($PanelUrl -and $EnrollToken) {
  Info "Checking Docker is reachable inside $Distro ..."
  $dockerOk = (wsl.exe -d $Distro -u root bash -c "command -v docker >/dev/null 2>&1 && docker info >/dev/null 2>&1 && echo ok") 2>$null
  if ($dockerOk -notmatch "ok") {
    Warn "Docker isn't reachable inside WSL yet. Start Docker Desktop, enable WSL integration for $Distro, then re-run with -PanelUrl/-EnrollToken."
    return
  }

  # Write the install script to a temp file inside WSL, then run it.
  # Passing a multi-line string via bash -c breaks on PowerShell 5.1.
  $template = @'
#!/bin/bash
set -e
export DEBIAN_FRONTEND=noninteractive
apt-get update
apt-get install -y curl ca-certificates
if ! command -v node >/dev/null 2>&1 || [ "$(node -p 'process.versions.node.split(".")[0]')" -lt 22 ]; then
  curl -fsSL https://deb.nodesource.com/setup_22.x | bash -
  apt-get install -y nodejs
fi
curl -fsSL __URL__/api/v1/agent/install.sh | ARCTEN_URL=__URL__ ARCTEN_ENROLL_TOKEN=__TOKEN__ bash
'@
  $bash = $template.Replace('__URL__', $PanelUrl).Replace('__TOKEN__', $EnrollToken)
  $tmpWin = [System.IO.Path]::GetTempFileName()
  [System.IO.File]::WriteAllText($tmpWin, $bash.Replace("`r`n", "`n"))
  $tmpWsl = (wsl.exe -d $Distro wslpath ($tmpWin -replace '\\', '/')) | Select-Object -First 1
  Info "Installing Node.js 22 and the Arcten agent inside $Distro ..."
  wsl.exe -d $Distro -u root bash $tmpWsl
  Remove-Item $tmpWin -ErrorAction SilentlyContinue
  Info "Done. The node should appear as connected in Arcten (Nodes). Its public IP is detected automatically."
} else {
  Info "Prerequisites are set up."
  Write-Host ""
  Write-Host "Next: in Arcten go to Nodes -> Add a node, generate a token, then run:" -ForegroundColor Green
  Write-Host "  .\install-agent.ps1 -PanelUrl <your-panel-url> -EnrollToken <token>" -ForegroundColor Green
  Write-Host ""
  Write-Host "The panel URL must be reachable from this machine (a LAN address, not localhost)." -ForegroundColor DarkGray
}
