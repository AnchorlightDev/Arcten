#Requires -RunAsAdministrator
<#
.SYNOPSIS
  Deploy the whole Arcten stack (control plane + a node agent) on one Windows
  machine, inside WSL2 with Docker Desktop.

.DESCRIPTION
  FOR DEVELOPMENT, TESTING AND SMALL SETUPS ONLY. Production control planes and
  nodes should be native Linux hosts (deploy/all-in-one/deploy-linux.sh).

    1. Runs deploy\windows\install-agent.ps1 (no enrolment) to install WSL2,
       the Ubuntu distro, Docker Desktop and systemd-in-WSL.
    2. Copies this repository into the distro's Linux filesystem (/opt/arcten),
       not /mnt/c, for build speed and correct permissions. deploy/docker/.env
       inside the distro is preserved across re-runs.
    3. Runs deploy/all-in-one/deploy-linux.sh inside the distro as root.
  Docker Desktop publishes the panel on Windows at http://localhost:3000.

  Re-run the script after any reboot it asks for, and to update.

.PARAMETER Domain       Panel hostname (production/HTTPS mode). Omit for local mode.
.PARAMETER Email        ACME email; required with -Domain.
.PARAMETER Ref          Git branch/tag/commit to deploy inside the distro.
.PARAMETER EnrollToken  One-time node enrolment token (lse_...).
.PARAMETER ApiToken     Platform-admin API token used to create the enrolment token automatically.
.PARAMETER SkipAgent    Install the control plane only.
.PARAMETER NonInteractive  Never prompt.
.PARAMETER Distro       WSL distro (default Ubuntu-24.04).

.EXAMPLE
  .\deploy-windows.ps1
.EXAMPLE
  .\deploy-windows.ps1 -EnrollToken "lse_..."
#>
param(
  [string]$Domain,
  [string]$Email,
  [string]$Ref,
  [string]$EnrollToken,
  [string]$ApiToken,
  [switch]$SkipAgent,
  [switch]$NonInteractive,
  [string]$Distro = "Ubuntu-24.04"
)
$ErrorActionPreference = "Stop"
function Info($m) { Write-Host "==> $m" -ForegroundColor Cyan }
function Warn($m) { Write-Host "Warning: $m" -ForegroundColor Yellow }
function Stop-WithRerun($m) {
  Write-Host ""
  Write-Host $m -ForegroundColor Yellow
  Write-Host "Then run this script again with the same parameters." -ForegroundColor Yellow
  exit 3
}
# Quote a value for bash: wrap in single quotes, escaping embedded single quotes.
function ConvertTo-BashArg([string]$s) { return "'" + $s.Replace("'", "'\''") + "'" }

Write-Host "Arcten all-in-one for Windows - for development, testing and small setups only." -ForegroundColor Magenta

$RepoRoot = (Resolve-Path (Join-Path $PSScriptRoot "..\..")).Path
$AgentScript = Join-Path $RepoRoot "deploy\windows\install-agent.ps1"
if (-not (Test-Path $AgentScript)) { throw "Can't find $AgentScript. Run this from an Arcten checkout." }
if ($Domain -and -not $Email) { throw "-Email is required with -Domain." }

# 1. Prerequisites (WSL2, distro, Docker Desktop, systemd) via the agent script --
Info "Checking prerequisites with deploy\windows\install-agent.ps1 ..."
& $AgentScript -Distro $Distro

$probe = (wsl.exe -d $Distro -u root -- bash -c "echo ready") 2>$null
if (($probe -join "") -notmatch "ready") {
  Stop-WithRerun "WSL distro $Distro isn't usable yet. If WSL was just installed, REBOOT Windows (and finish the Ubuntu first-run user setup)."
}
# install-agent.ps1 restarts WSL (wsl --shutdown); give Docker Desktop a minute to reconnect.
$dockerOk = ""
for ($i = 0; $i -lt 12; $i++) {
  $dockerOk = (wsl.exe -d $Distro -u root -- bash -c "docker info >/dev/null 2>&1 && docker compose version >/dev/null 2>&1 && echo ok") 2>$null
  if (($dockerOk -join "") -match "ok") { break }
  Start-Sleep -Seconds 5
}
if (($dockerOk -join "") -notmatch "ok") {
  Stop-WithRerun ("Docker isn't reachable inside $Distro. Start Docker Desktop, accept its terms, keep 'Use the WSL 2 based engine' on, " +
    "and enable Settings -> Resources -> WSL integration for $Distro. If Docker Desktop was just installed, you may need to sign out or reboot.")
}

# 2. Copy the repo into the distro's Linux filesystem ------------------------------
$WslSrc = ((wsl.exe -d $Distro -u root -- wslpath -a "$RepoRoot") -join "").Trim()
if (-not $WslSrc) { throw "Couldn't translate $RepoRoot to a WSL path." }
Info "Copying $RepoRoot into $Distro at /opt/arcten (keeps deploy/docker/.env) ..."
$copy = @'
set -e
mkdir -p /opt/arcten
cd __SRC__
tar --exclude=./node_modules --exclude='*/node_modules' --exclude=./.pnpm-store \
    --exclude=./deploy/docker/.env --exclude=./deploy/docker/backups --exclude='./*.tgz' \
    -cf - . | tar -C /opt/arcten --no-same-owner -xf -
find /opt/arcten -name '*.sh' -exec sed -i 's/\r$//' {} +
chown -R root:root /opt/arcten
git config --global --get-all safe.directory | grep -qx /opt/arcten || git config --global --add safe.directory /opt/arcten
# With a -Ref, discard line-ending/working-copy differences so the checkout is clean.
if [ -n "__REF__" ] && [ -d /opt/arcten/.git ]; then git -C /opt/arcten reset -q --hard; fi
'@
$refFlag = ""
if ($Ref) { $refFlag = "1" }
$copy = $copy.Replace('__SRC__', (ConvertTo-BashArg $WslSrc)).Replace('__REF__', $refFlag).Replace("`r`n", "`n")
wsl.exe -d $Distro -u root -- bash -c $copy
if ($LASTEXITCODE -ne 0) { throw "Copying the repository into $Distro failed." }

# 3. Run the Linux all-in-one deploy inside the distro -----------------------------
$argsList = @("--dir", "/opt/arcten")
if ($Domain)         { $argsList += @("--domain", $Domain) }
if ($Email)          { $argsList += @("--email", $Email) }
if ($Ref)            { $argsList += @("--ref", $Ref) }
if ($EnrollToken)    { $argsList += @("--enroll-token", $EnrollToken) }
if ($SkipAgent)      { $argsList += "--skip-agent" }
if ($NonInteractive) { $argsList += "--non-interactive" }
$bashArgs = ($argsList | ForEach-Object { ConvertTo-BashArg $_ }) -join " "
$envPrefix = "ARCTEN_NO_PULL=1"
if ($ApiToken) { $envPrefix += " ARCTEN_TOKEN=" + (ConvertTo-BashArg $ApiToken) }
Info "Running deploy-linux.sh inside $Distro (first build takes several minutes) ..."
wsl.exe -d $Distro -u root -- bash -c "$envPrefix bash /opt/arcten/deploy/all-in-one/deploy-linux.sh $bashArgs"
$rc = $LASTEXITCODE
if ($rc -ne 0) {
  Write-Host "deploy-linux.sh failed (exit $rc). Log inside the distro: /var/log/arcten-install.log" -ForegroundColor Red
  Write-Host "  wsl -d $Distro -u root -- tail -n 60 /var/log/arcten-install.log"
  exit $rc
}

Write-Host ""
if ($Domain) { Info "Panel: https://$Domain  (local: http://localhost:3000)" }
else         { Info "Panel: http://localhost:3000" }
Write-Host "Other machines on your LAN can't use 'localhost'; for remote nodes use this PC's LAN address and open ports 3000/8443 in Windows Firewall." -ForegroundColor DarkGray
Write-Host "Re-run this script to update. Docker Desktop must be running for Arcten to be up." -ForegroundColor DarkGray
