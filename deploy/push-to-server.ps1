#!/usr/bin/env pwsh
# Push the local Arcten checkout to a remote Linux server and redeploy.
#
#   .\deploy\push-to-server.ps1
#   .\deploy\push-to-server.ps1 -RemoteHost shadowolf@shadow1
#   .\deploy\push-to-server.ps1 -RemoteHost shadowolf@shadow1 -RemoteDir /opt/arcten
#   .\deploy\push-to-server.ps1 -DeployArgs "--domain arcten.example.com --email ops@example.com"
#
# What it does:
#   1. Tar the repo (excluding node_modules, .git, .next)
#   2. SCP the archive + a small deploy helper to the server
#   3. SSH in and run the helper with sudo
#
param(
    [string]$RemoteHost = "shadowolf@209.177.158.208",
    [int]$Port = 2222,
    [string]$RemoteDir = "/opt/arcten",
    [string]$DeployArgs = ""
)

$ErrorActionPreference = "Stop"

# Find repo root
$ScriptDir = if ($PSScriptRoot) { $PSScriptRoot } else { Get-Location }
$RepoRoot = (Resolve-Path (Join-Path $ScriptDir "..")).Path
if (-not (Test-Path "$RepoRoot\deploy\all-in-one\deploy-linux.sh")) {
    $RepoRoot = (Resolve-Path (Join-Path $ScriptDir "..\..")).Path
}
if (-not (Test-Path "$RepoRoot\deploy\all-in-one\deploy-linux.sh")) {
    Write-Error "Cannot find the Arcten repo root."
    exit 1
}

$RepoName = Split-Path -Leaf $RepoRoot
$TarFile = Join-Path $env:TEMP "arcten-deploy.tar.gz"
$HelperFile = Join-Path $env:TEMP "arcten-remote-deploy.sh"

Write-Host ""
Write-Host "  Arcten deploy to $RemoteHost" -ForegroundColor Cyan
Write-Host "  Local:  $RepoRoot" -ForegroundColor DarkGray
Write-Host "  Remote: $RemoteDir" -ForegroundColor DarkGray
Write-Host ""

# 1. Package
Write-Host "[1/5] Packaging repo (excluding node_modules, .next)..." -ForegroundColor Yellow
if (Test-Path $TarFile) { Remove-Item $TarFile -Force }
$Parent = Split-Path -Parent $RepoRoot
tar --exclude node_modules --exclude .next -czf $TarFile -C $Parent $RepoName
$sizeMB = [math]::Round((Get-Item $TarFile).Length / 1MB, 1)
Write-Host "  Archive: $sizeMB MB" -ForegroundColor DarkGray

# 2. Write the remote helper script (avoids quoting issues with inline SSH)
Write-Host "[2/5] Preparing deploy helper..." -ForegroundColor Yellow
$helperContent = @"
#!/usr/bin/env bash
set -Eeuo pipefail

REMOTE_DIR="$RemoteDir"
REPO_NAME="$RepoName"
DEPLOY_ARGS="$DeployArgs"
STAGING="/tmp/arcten-incoming"
TARBALL="/tmp/arcten-deploy.tar.gz"

ts() { date '+%H:%M:%S'; }

echo "[`$(ts)] Extracting archive..."
rm -rf "`$STAGING"
mkdir -p "`$STAGING"
tar -xzf "`$TARBALL" -C "`$STAGING"
echo "[`$(ts)] Extracted."

INCOMING="`$STAGING/`$REPO_NAME"
[ -d "`$INCOMING/deploy/all-in-one" ] || { echo "ERROR: archive missing deploy scripts"; exit 1; }

# Back up .env
ENV_BACKUP=""
if [ -f "`$REMOTE_DIR/deploy/docker/.env" ]; then
    ENV_BACKUP="`$(mktemp)"
    cp "`$REMOTE_DIR/deploy/docker/.env" "`$ENV_BACKUP"
    echo "[`$(ts)] Backed up .env"
fi

# Swap directories
if [ -d "`$REMOTE_DIR" ]; then
    rm -rf "`${REMOTE_DIR}.old"
    mv "`$REMOTE_DIR" "`${REMOTE_DIR}.old"
    echo "[`$(ts)] Previous install moved to `${REMOTE_DIR}.old"
fi
mv "`$INCOMING" "`$REMOTE_DIR"

# Restore .env
if [ -n "`$ENV_BACKUP" ]; then
    mkdir -p "`$REMOTE_DIR/deploy/docker"
    cp "`$ENV_BACKUP" "`$REMOTE_DIR/deploy/docker/.env"
    chmod 600 "`$REMOTE_DIR/deploy/docker/.env"
    rm -f "`$ENV_BACKUP"
    echo "[`$(ts)] Restored .env"
fi

# Clean up temp files
rm -f "`$TARBALL"
rm -rf "`$STAGING"

echo "[`$(ts)] Fixing line endings (Windows CRLF to Unix LF) on all text files..."
find "`$REMOTE_DIR" -path "`$REMOTE_DIR/.git" -prune -o -path "`$REMOTE_DIR/node_modules" -prune -o -type f -print0 | xargs -0 grep -rlZ $'\r' 2>/dev/null | xargs -0 sed -i 's/\r$//' 2>/dev/null || true
echo "[`$(ts)] Line endings fixed."

LOGFILE="/tmp/arcten-deploy.log"
echo "[`$(ts)] Starting deploy script (output logged to `$LOGFILE)..."
echo "-----------------------------------------------------------"
nohup bash "`$REMOTE_DIR/deploy/all-in-one/deploy-linux.sh" `$DEPLOY_ARGS > "`$LOGFILE" 2>&1 &
DEPLOY_PID=`$!
echo "[`$(ts)] Deploy PID: `$DEPLOY_PID"

# Tail the log and wait for completion
tail -f "`$LOGFILE" --pid=`$DEPLOY_PID 2>/dev/null || {
    # If tail --pid is not supported, poll manually
    while kill -0 `$DEPLOY_PID 2>/dev/null; do
        sleep 2
        tail -n 5 "`$LOGFILE" 2>/dev/null | head -1
    done
    cat "`$LOGFILE"
}
wait `$DEPLOY_PID
DEPLOY_EXIT=`$?
echo "-----------------------------------------------------------"
echo "[`$(ts)] Deploy script finished (exit code: `$DEPLOY_EXIT)."
if [ `$DEPLOY_EXIT -ne 0 ]; then
    echo "DEPLOY FAILED. Last 20 lines of log:"
    tail -20 "`$LOGFILE"
    exit `$DEPLOY_EXIT
fi
"@
$helperContent = $helperContent -replace "`r`n", "`n"
[System.IO.File]::WriteAllBytes($HelperFile, [System.Text.Encoding]::UTF8.GetBytes($helperContent))

# 3. Upload
Write-Host "[3/5] Uploading to $RemoteHost..." -ForegroundColor Yellow
scp -P $Port $TarFile "${RemoteHost}:/tmp/arcten-deploy.tar.gz"
if ($LASTEXITCODE -ne 0) { Write-Error "SCP upload of archive failed."; exit 1 }
scp -P $Port $HelperFile "${RemoteHost}:/tmp/arcten-remote-deploy.sh"
if ($LASTEXITCODE -ne 0) { Write-Error "SCP upload of helper script failed."; exit 1 }

# 4. Run
Write-Host "[4/5] Deploying on $RemoteHost (sudo required)..." -ForegroundColor Yellow
ssh -t -p $Port $RemoteHost "sudo bash /tmp/arcten-remote-deploy.sh"
$deployExit = $LASTEXITCODE

# 5. Clean up local temp files
Remove-Item $TarFile -Force -ErrorAction SilentlyContinue
Remove-Item $HelperFile -Force -ErrorAction SilentlyContinue

if ($deployExit -ne 0) {
    Write-Host ""
    Write-Host "  Deploy may have failed. Check the server logs." -ForegroundColor Red
    Write-Host "  Previous install is at ${RemoteDir}.old on the server." -ForegroundColor DarkGray
    exit 1
}

Write-Host ""
Write-Host "[5/5] Deploy complete!" -ForegroundColor Green
Write-Host "  Previous install kept at ${RemoteDir}.old on the server." -ForegroundColor DarkGray
Write-Host ""
