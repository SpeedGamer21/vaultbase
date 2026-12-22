<#
.SYNOPSIS
  Install Vaultbase on Windows: vaultbase.exe in Program Files, data and config in ProgramData, and a scheduled task
  that starts it at boot as SYSTEM (and restarts it if it stops). Re-run to upgrade; config and data are kept.

.EXAMPLE
  # from an elevated PowerShell
  irm https://raw.githubusercontent.com/SpeedGamer21/vaultbase/main/deploy/windows/install.ps1 -OutFile install.ps1
  .\install.ps1 -Port 2226 -OpenFirewall
  .\install.ps1 -Binary .\vaultbase-win-x64.exe
  .\install.ps1 -Agent -ServerUrl https://backup.example.com -Token vba_xxx
  .\install.ps1 -Uninstall [-Purge]
#>
[CmdletBinding()]
param(
  [string]$Version = 'latest',
  [string]$Binary = '',
  [int]$Port = 2226,
  [string]$AppUrl = '',
  [switch]$OpenFirewall,
  [switch]$Agent,
  [string]$ServerUrl = '',
  [string]$Token = '',
  [switch]$NoStart,
  [switch]$Uninstall,
  [switch]$Purge
)
$ErrorActionPreference = 'Stop'
$Repo = 'SpeedGamer21/vaultbase'
$InstallDir = Join-Path $env:ProgramFiles 'Vaultbase'
$Exe = Join-Path $InstallDir 'vaultbase.exe'
$DataDir = Join-Path $env:ProgramData 'Vaultbase'
$TaskName = if ($Agent) { 'Vaultbase Agent' } else { 'Vaultbase' }
$WorkDir = if ($Agent) { Join-Path $DataDir 'agent' } else { $DataDir }
$EnvFile = Join-Path $WorkDir '.env'

function Say($m) { Write-Host "==> $m" -ForegroundColor Cyan }
function Stop-VaultbaseTask($name) {
  $t = Get-ScheduledTask -TaskName $name -ErrorAction SilentlyContinue
  if ($t) {
    Stop-ScheduledTask -TaskName $name -ErrorAction SilentlyContinue
    # the task stops; make sure its process is gone before the exe is replaced
    Get-Process vaultbase -ErrorAction SilentlyContinue | Where-Object { $_.Path -eq $Exe } | Stop-Process -Force -ErrorAction SilentlyContinue
    Start-Sleep -Seconds 1
  }
  return $t
}

$principal = New-Object Security.Principal.WindowsPrincipal([Security.Principal.WindowsIdentity]::GetCurrent())
if (-not $principal.IsInRole([Security.Principal.WindowsBuiltInRole]::Administrator)) { throw 'Run this from an elevated PowerShell (Run as administrator).' }

# ------------------------------------------------------------------ uninstall
if ($Uninstall) {
  foreach ($n in 'Vaultbase', 'Vaultbase Agent') {
    if (Stop-VaultbaseTask $n) { Say "Removing task $n"; Unregister-ScheduledTask -TaskName $n -Confirm:$false }
  }
  Get-NetFirewallRule -DisplayName 'Vaultbase' -ErrorAction SilentlyContinue | Remove-NetFirewallRule
  if (Test-Path $InstallDir) { Remove-Item $InstallDir -Recurse -Force }
  if ($Purge) { Say "Deleting $DataDir"; Remove-Item $DataDir -Recurse -Force -ErrorAction SilentlyContinue }
  else { Say "Kept $DataDir (use -Purge to delete it, including the APP_KEY)" }
  return
}

# ------------------------------------------------------------------ binary
$tmp = Join-Path ([IO.Path]::GetTempPath()) ("vaultbase-" + [guid]::NewGuid())
New-Item -ItemType Directory -Path $tmp | Out-Null
try {
  $new = Join-Path $tmp 'vaultbase.exe'
  if ($Binary) {
    Copy-Item -LiteralPath $Binary -Destination $new
  } else {
    $base = if ($Version -eq 'latest') { "https://github.com/$Repo/releases/latest/download" } else { "https://github.com/$Repo/releases/download/$Version" }
    Say "Downloading vaultbase-win-x64.exe ($Version)"
    $ProgressPreference = 'SilentlyContinue'
    Invoke-WebRequest -UseBasicParsing -Uri "$base/vaultbase-win-x64.exe" -OutFile $new
    $sums = $null
    try { $sums = (Invoke-WebRequest -UseBasicParsing -Uri "$base/SHA256SUMS").Content } catch { Write-Warning 'No SHA256SUMS published: checksum not verified' }
    if ($sums) {
      if ($sums -is [byte[]]) { $sums = [Text.Encoding]::ASCII.GetString($sums) }
      $want = ($sums -split "`n" | Where-Object { $_ -match 'vaultbase-win-x64\.exe\s*$' } | ForEach-Object { ($_ -split '\s+')[0] }) | Select-Object -First 1
      $got = (Get-FileHash -Algorithm SHA256 $new).Hash.ToLower()
      if (-not $want -or $want.ToLower() -ne $got) { throw 'Checksum mismatch for vaultbase-win-x64.exe' }
      Say 'Checksum verified'
    }
  }
  Unblock-File $new
  $newVersion = (& $new version).Trim()
  if ($LASTEXITCODE -ne 0) { throw 'The downloaded binary does not run on this system' }

  # ---------------------------------------------------------------- data dir + config
  New-Item -ItemType Directory -Force -Path $WorkDir, (Join-Path $DataDir 'backups') | Out-Null
  # Only SYSTEM and Administrators may read the config (it holds APP_KEY) and backup metadata.
  icacls $DataDir /inheritance:r /grant:r 'SYSTEM:(OI)(CI)F' 'Administrators:(OI)(CI)F' | Out-Null
  if (-not (Test-Path $EnvFile)) {
    Say "Writing $EnvFile"
    if ($Agent) {
      if (-not $ServerUrl -or -not $Token) { throw '-Agent needs -ServerUrl and -Token' }
      @(
        '# Vaultbase agent. Restart after editing: Restart-ScheduledTask "Vaultbase Agent" (or reboot)',
        "VAULTBASE_URL=$ServerUrl", "VAULTBASE_AGENT_TOKEN=$Token", "DATA_DIR=$WorkDir", 'WORKER_CONCURRENCY=2',
        "VAULTBASE_LOG_FILE=$(Join-Path $WorkDir 'vaultbase-agent.log')"
      ) | Set-Content -Encoding ascii $EnvFile
    } else {
      if (-not $AppUrl) { $AppUrl = "http://$($env:COMPUTERNAME.ToLower()):$Port" }
      $bytes = New-Object byte[] 32; [Security.Cryptography.RandomNumberGenerator]::Create().GetBytes($bytes)
      @(
        "# Vaultbase server. All options: https://github.com/$Repo#configuration-reference",
        '# Restart after editing: Stop-ScheduledTask Vaultbase; Start-ScheduledTask Vaultbase',
        "PORT=$Port", "APP_URL=$AppUrl", "DATA_DIR=$DataDir", "VAULTBASE_LOG_FILE=$(Join-Path $DataDir 'vaultbase.log')",
        '# Encrypts stored credentials and backups. BACK IT UP: without it, encrypted backups cannot be read.',
        "APP_KEY=base64:$([Convert]::ToBase64String($bytes))",
        '# METRICS_TOKEN=', '# MAIL_URL=smtp://user:pass@smtp.example.com:587'
      ) | Set-Content -Encoding ascii $EnvFile
    }
  } else { Say "Keeping existing $EnvFile" }

  # ---------------------------------------------------------------- install + task
  if (Stop-VaultbaseTask $TaskName) { Say "Stopped $TaskName for the upgrade" }
  New-Item -ItemType Directory -Force -Path $InstallDir | Out-Null
  Copy-Item -LiteralPath $new -Destination $Exe -Force
  Say "Installed $Exe ($newVersion)"
} finally { Remove-Item $tmp -Recurse -Force -ErrorAction SilentlyContinue }

$cmd = if ($Agent) { 'agent' } else { 'server' }
$action = New-ScheduledTaskAction -Execute $Exe -Argument $cmd -WorkingDirectory $WorkDir
$trigger = New-ScheduledTaskTrigger -AtStartup
$settings = New-ScheduledTaskSettingsSet -AllowStartIfOnBatteries -DontStopIfGoingOnBatteries -StartWhenAvailable `
  -ExecutionTimeLimit ([TimeSpan]::Zero) -RestartCount 999 -RestartInterval (New-TimeSpan -Minutes 1) -MultipleInstances IgnoreNew
$taskPrincipal = New-ScheduledTaskPrincipal -UserId 'SYSTEM' -LogonType ServiceAccount -RunLevel Highest
Register-ScheduledTask -TaskName $TaskName -Description "Vaultbase $cmd (database backups)" -Action $action -Trigger $trigger `
  -Settings $settings -Principal $taskPrincipal -Force | Out-Null
Say "Registered scheduled task '$TaskName' (starts at boot as SYSTEM)"

if ($OpenFirewall -and -not $Agent) {
  if (-not (Get-NetFirewallRule -DisplayName 'Vaultbase' -ErrorAction SilentlyContinue)) {
    New-NetFirewallRule -DisplayName 'Vaultbase' -Direction Inbound -Protocol TCP -LocalPort $Port -Action Allow -Program $Exe | Out-Null
    Say "Opened TCP $Port in Windows Firewall"
  }
}

if ($NoStart) { Say "Installed. Start it with: Start-ScheduledTask '$TaskName'"; return }
Start-ScheduledTask -TaskName $TaskName

if ($Agent) {
  Start-Sleep -Seconds 3
  if (-not (Get-Process vaultbase -ErrorAction SilentlyContinue | Where-Object { $_.Path -eq $Exe })) { throw 'The agent did not start: check the token and server URL in ' + $EnvFile }
  Say 'Agent running.'
  return
}
$portNow = ((Get-Content $EnvFile | Where-Object { $_ -match '^PORT=' }) -replace '^PORT=', '') ; if (-not $portNow) { $portNow = 2226 }
$urlNow = ((Get-Content $EnvFile | Where-Object { $_ -match '^APP_URL=' }) -replace '^APP_URL=', '')
for ($i = 0; $i -lt 30; $i++) {
  try {
    $r = Invoke-WebRequest -UseBasicParsing -Uri "http://127.0.0.1:$portNow/health" -TimeoutSec 2
    if ($r.StatusCode -eq 200) {
      Say "Vaultbase $newVersion is running: open $urlNow to create the first admin account"
      Write-Host "    Config:  $EnvFile   (back up APP_KEY!)"
      Write-Host "    Data:    $DataDir   (use $DataDir\backups as the path of a Local volume)"
      Write-Host "    Logs:    $(Join-Path $DataDir 'vaultbase.log')"
      Write-Host "    Control: Stop-ScheduledTask Vaultbase / Start-ScheduledTask Vaultbase"
      Write-Host "    Upgrade: re-run this script"
      return
    }
  } catch { Start-Sleep -Seconds 1 }
}
throw "Vaultbase did not answer on port $portNow. See $(Join-Path $DataDir 'vaultbase.log')"
