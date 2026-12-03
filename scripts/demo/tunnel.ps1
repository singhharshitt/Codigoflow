# CodigoFlow deployment tunnel with health watchdog and automatic recovery.
#   Local 127.0.0.1:18000  ->  control EC2 127.0.0.1:8000 (FastAPI, never public)
#
# Uses the "codigoflow-control" SSH alias (Session Manager ProxyCommand, so no public IP is
# involved). Recovery rules:
#   * The real FastAPI /health endpoint is probed every $CheckSeconds. An ssh process that is
#     alive but no longer forwards (half-dead Session Manager stream on a flaky network) is
#     killed after $FailLimit consecutive failed probes and a new session is started.
#   * If another process already listens on the port it is adopted while /health answers. When
#     it stops answering it is replaced only if its command line proves it is a CodigoFlow
#     tunnel (ssh -L 127.0.0.1:18000:127.0.0.1:8000); anything else is reported, never killed.
#   * Reconnects back off 5 s -> 60 s; a healthy session resets the back-off.
#   * Only one copy runs at a time (named mutex).
# Log: %LOCALAPPDATA%\CodigoFlow\tunnel.log. Stop with Ctrl+C.
param(
  [string]$HostAlias = 'codigoflow-control',
  [int]$LocalPort = 18000,
  [int]$RemotePort = 8000,
  [int]$RetrySeconds = 5,
  [int]$MaxRetrySeconds = 60,
  [int]$CheckSeconds = 15,
  [int]$FailLimit = 4,
  [switch]$Once  # exit after the first session ends (used by tests)
)

$ErrorActionPreference = 'Continue'
$HealthUrl = "http://127.0.0.1:$LocalPort/health"
$Forward = "127.0.0.1:${LocalPort}:127.0.0.1:${RemotePort}"

$logDir = Join-Path $env:LOCALAPPDATA 'CodigoFlow'
New-Item -ItemType Directory -Force $logDir | Out-Null
$LogFile = Join-Path $logDir 'tunnel.log'
function Write-Log([string]$Msg, [string]$Color = 'Gray') {
  $line = '{0}  {1}' -f (Get-Date -Format 'yyyy-MM-dd HH:mm:ss'), $Msg
  Write-Host $line -ForegroundColor $Color
  try { Add-Content -Path $LogFile -Value $line -Encoding ascii } catch { Write-Host "  (log write failed: $($_.Exception.Message))" }
}

$mutex = New-Object System.Threading.Mutex($false, "Global\CodigoFlowTunnel$LocalPort")
if (-not $mutex.WaitOne(0)) {
  Write-Log "another CodigoFlow tunnel watchdog for port $LocalPort is already running; exiting" 'Yellow'
  exit 0
}

# Prefer Git for Windows' OpenSSH (the inbox 9.5 client stalled on ~1 in 4 connections).
$Ssh = $env:CODIGOFLOW_SSH_BIN
if (-not $Ssh) {
  $gitSsh = Join-Path $env:ProgramFiles 'Git\usr\bin\ssh.exe'
  $Ssh = if (Test-Path $gitSsh) { $gitSsh } else { (Get-Command ssh -ErrorAction SilentlyContinue).Source }
}
# The Session Manager ProxyCommand runs aws.exe, which needs the plugin on PATH.
$plugin = Join-Path $env:LOCALAPPDATA 'Programs\SessionManagerPlugin\bin'
if ((Test-Path $plugin) -and (($env:Path -split ';') -notcontains $plugin)) { $env:Path = "$env:Path;$plugin" }

function Test-Health {
  try {
    $r = Invoke-WebRequest -Uri $HealthUrl -UseBasicParsing -TimeoutSec 8
    return ($r.StatusCode -eq 200 -and $r.Content -match 'healthy')
  } catch { return $false }
}

function Get-PortOwner {
  $l = Get-NetTCPConnection -LocalAddress 127.0.0.1 -LocalPort $LocalPort -State Listen -ErrorAction SilentlyContinue | Select-Object -First 1
  if (-not $l) { return $null }
  return Get-CimInstance Win32_Process -Filter "ProcessId=$($l.OwningProcess)" -ErrorAction SilentlyContinue
}

function Test-IsOurTunnel($proc) {
  return ($proc -and $proc.Name -match '^ssh(\.exe)?$' -and $proc.CommandLine -match [regex]::Escape($Forward))
}

Write-Log "tunnel watchdog: $Forward via $HostAlias ($Ssh); health $HealthUrl every ${CheckSeconds}s" 'Cyan'
$delay = $RetrySeconds
while ($true) {
  # 1. Someone already owns the port: adopt it while it is healthy.
  $owner = Get-PortOwner
  if ($owner) {
    $fails = 0
    Write-Log "port $LocalPort is held by PID $($owner.ProcessId) ($($owner.Name)); watching its health"
    while ($owner -and (Get-Process -Id $owner.ProcessId -ErrorAction SilentlyContinue)) {
      if (Test-Health) { $fails = 0; $delay = $RetrySeconds } else { $fails++ }
      if ($fails -ge $FailLimit) {
        if (Test-IsOurTunnel $owner) {
          Write-Log "existing CodigoFlow tunnel PID $($owner.ProcessId) failed $fails health checks; replacing it" 'Yellow'
          Stop-Process -Id $owner.ProcessId -Force -ErrorAction SilentlyContinue
        } else {
          Write-Log "port $LocalPort is held by a non-CodigoFlow process (PID $($owner.ProcessId) $($owner.Name)) that does not answer /health; not touching it - free the port manually" 'Red'
          # Re-check every few seconds so a freed port is picked up quickly.
          for ($i = 0; $i -lt 20 -and (Get-Process -Id $owner.ProcessId -ErrorAction SilentlyContinue); $i++) { Start-Sleep -Seconds 3 }
          $fails = 0
        }
        break
      }
      Start-Sleep -Seconds $CheckSeconds
    }
    Start-Sleep -Seconds 2
    continue
  }

  # 2. Start our own session and watch it.
  Write-Log 'connecting...'
  $sshArgs = @('-N', '-o', 'BatchMode=yes', '-o', 'ExitOnForwardFailure=yes', '-o', 'ServerAliveInterval=15',
            '-o', 'ServerAliveCountMax=4', '-o', 'ConnectTimeout=30', '-o', 'TCPKeepAlive=yes',
            '-L', $Forward, $HostAlias)
  $started = Get-Date
  $proc = Start-Process -FilePath $Ssh -ArgumentList $sshArgs -NoNewWindow -PassThru
  $fails = 0
  $killed = $false
  $everHealthy = $false
  while (-not $proc.HasExited) {
    Start-Sleep -Seconds $CheckSeconds
    if ($proc.HasExited) { break }
    if (Test-Health) {
      if (-not $everHealthy) { Write-Log "tunnel healthy (PID $($proc.Id))" 'Green' }
      $everHealthy = $true; $fails = 0; $delay = $RetrySeconds
    } else {
      $fails++
      # Give a fresh session time to come up (Session Manager handshake can take ~10 s).
      $grace = (-not $everHealthy) -and (((Get-Date) - $started).TotalSeconds -lt 60)
      if (-not $grace -and $fails -ge $FailLimit) {
        Write-Log "ssh PID $($proc.Id) is alive but /health failed $fails times in a row; restarting the session" 'Yellow'
        Stop-Process -Id $proc.Id -Force -ErrorAction SilentlyContinue
        $killed = $true
        break
      }
    }
  }
  $code = if ($killed) { 'killed by watchdog' } elseif ($proc.HasExited) { $proc.ExitCode } else { 'unknown' }
  if ($Once) { Write-Log "session ended (exit $code); -Once given, exiting"; break }
  if ($everHealthy -and ((Get-Date) - $started).TotalSeconds -gt 120) { $delay = $RetrySeconds }
  Write-Log "tunnel closed (exit $code); reconnecting in ${delay}s" 'Yellow'
  Start-Sleep -Seconds $delay
  $delay = [Math]::Min($delay * 2, $MaxRetrySeconds)
}
