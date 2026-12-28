# Meelin installer for Windows (PowerShell 5.1+ or PowerShell 7).
#   irm https://raw.githubusercontent.com/arkapravasinha/meelin/main/install.ps1 | iex
# Options (env): MEELIN_REPO, MEELIN_SRC (local checkout), MEELIN_INSTALL_DIR (default %LOCALAPPDATA%\meelin),
#                MEELIN_NO_MODIFY_PATH=1, MEELIN_VERSION (git ref)
# Per-user install: no admin rights, no execution-policy changes.
$ErrorActionPreference = 'Stop'
Set-StrictMode -Version Latest

function Say($m)  { Write-Host "> $m" -ForegroundColor Cyan }
function Ok($m)   { Write-Host "OK $m" -ForegroundColor Green }
function Warn($m) { Write-Host "! $m" -ForegroundColor Yellow }
function Die($m)  { Write-Host "ERROR $m" -ForegroundColor Red; exit 1 }

Write-Host ""; Write-Host "Meelin " -NoNewline; Write-Host "- self-improving coding harness" -ForegroundColor DarkGray; Write-Host ""

if ($PSVersionTable.PSVersion.Major -lt 5) { Die "PowerShell 5.1 or newer is required" }
if (-not [Environment]::Is64BitOperatingSystem) { Die "Meelin needs 64-bit Windows (Bun requirement)" }

$Root = if ($env:MEELIN_INSTALL_DIR) { $env:MEELIN_INSTALL_DIR } else { Join-Path $env:LOCALAPPDATA 'meelin' }
$App  = Join-Path $Root 'app'
$Bin  = Join-Path $Root 'bin'
$Repo = if ($env:MEELIN_REPO) { $env:MEELIN_REPO } else { 'https://github.com/arkapravasinha/meelin' }

# 1. Bun
$bun = Get-Command bun -ErrorAction SilentlyContinue
if (-not $bun) {
  Say 'Installing Bun (user-level, https://bun.sh)'
  powershell -NoProfile -ExecutionPolicy Bypass -Command "irm bun.sh/install.ps1 | iex" | Out-Null
  $env:Path = "$env:USERPROFILE\.bun\bin;$env:Path"
  $bun = Get-Command bun -ErrorAction SilentlyContinue
  if (-not $bun) { Die 'Bun install failed. Install manually from https://bun.sh and re-run.' }
}
Ok "Bun $(& bun --version)"

# 2. Source
New-Item -ItemType Directory -Force -Path $Root | Out-Null
if ($env:MEELIN_SRC) {
  if (-not (Test-Path (Join-Path $env:MEELIN_SRC 'src\cli.ts'))) { Die "MEELIN_SRC=$($env:MEELIN_SRC) is not a Meelin checkout" }
  Say "Copying from $($env:MEELIN_SRC)"
  if (Test-Path $App) { Remove-Item -Recurse -Force $App }
  New-Item -ItemType Directory -Force -Path $App | Out-Null
  Get-ChildItem -Force $env:MEELIN_SRC | Where-Object { $_.Name -notin @('node_modules', '.git', '.meelin', 'dist') } | Copy-Item -Destination $App -Recurse -Force
} else {
  if (-not (Get-Command git -ErrorAction SilentlyContinue)) { Die 'git is required (winget install Git.Git)' }
  if (Test-Path (Join-Path $App '.git')) {
    Say "Updating $App"
    $ref = if ($env:MEELIN_VERSION) { $env:MEELIN_VERSION } else { 'HEAD' }
    git -C $App fetch -q --depth 1 origin $ref; git -C $App reset -q --hard FETCH_HEAD
  } else {
    Say 'Downloading Meelin'
    if (Test-Path $App) { Remove-Item -Recurse -Force $App }
    $cloneArgs = @('clone', '-q', '--depth', '1'); if ($env:MEELIN_VERSION) { $cloneArgs += @('--branch', $env:MEELIN_VERSION) }
    git @cloneArgs $Repo $App; if ($LASTEXITCODE -ne 0) { Die "clone failed: $Repo" }
  }
}
Ok "Installed to $App"

# 3. Launchers: meelin.cmd (cmd/PowerShell) + meelin (Git Bash)
New-Item -ItemType Directory -Force -Path $Bin | Out-Null
$cli = Join-Path $App 'src\cli.ts'
# -Encoding Default keeps accented letters in the user folder's name
Set-Content -Encoding Default -Path (Join-Path $Bin 'meelin.cmd') -Value "@echo off`r`nbun `"$cli`" %*"
Set-Content -Encoding Default -Path (Join-Path $Bin 'meelin') -Value "#!/usr/bin/env sh`nexec bun `"$($cli -replace '\\','/')`" `"`$@`""
Ok "Linked $Bin\meelin.cmd"

# 4. PATH (user scope, idempotent)
$userPath = [Environment]::GetEnvironmentVariable('Path', 'User'); if (-not $userPath) { $userPath = '' }
if (($userPath -split ';') -notcontains $Bin) {
  if (-not $env:MEELIN_NO_MODIFY_PATH) {
    [Environment]::SetEnvironmentVariable('Path', ($(if ($userPath) { "$userPath;" } else { '' }) + $Bin), 'User')
    Ok "Added $Bin to your user PATH"
  } else { Warn "Add $Bin to PATH" }
}
$env:Path = "$Bin;$env:Path"

# 5. Verify
$v = & (Join-Path $Bin 'meelin.cmd') --version 2>$null
if ($LASTEXITCODE -ne 0 -or -not $v) { Die "meelin did not start - run: $Bin\meelin.cmd doctor" }
Ok "meelin $v"

Write-Host ""; Write-Host "Next"
Write-Host "  cd your-repo"
Write-Host "  meelin setup     " -NoNewline; Write-Host "# connect a model (Ollama, OmniRoute, OpenAI, Claude, Vertex...)" -ForegroundColor DarkGray
Write-Host "  meelin serve     " -NoNewline; Write-Host "# dashboard" -ForegroundColor DarkGray
Write-Host ""; Write-Host "Open a new terminal so PATH changes apply." -ForegroundColor DarkGray
