# CodigoFlow demo launcher (Windows PowerShell 5.1+). Run from anywhere:
#
#   powershell -ExecutionPolicy Bypass -File scripts\demo\start-demo.ps1
#
# Options:
#   -ControlIp 1.2.3.4   manual fallback when the AWS CLI is not available
#   -FixSecurityGroup    with the AWS CLI: offer to add ONE narrow SSH rule for your
#                        current public IP (asks for confirmation; never 0.0.0.0/0)
#   -Access auto|direct|ssm
#                        auto (default): direct SSH; if port 22 is blocked and the control node is
#                        registered with AWS Systems Manager, go through Session Manager instead
#                        (no inbound SSH rule needed, so a changing laptop IP does not matter)
#   -CheckOnly           verify only: start nothing, change nothing
#   -NoBrowser           do not open the dashboard
#
# What it does:
#   1. Finds the control EC2 public IP (AWS CLI by instance ID, else -ControlIp, else ~/.ssh/config)
#      and checks both instances are running and healthy (AWS CLI only)
#   2. Updates the codigoflow-control HostName in ~/.ssh/config (backup first; other settings kept)
#   3. Detects your public IP and checks the security group allows it for SSH (AWS CLI only)
#   4. Tests SSH and explains failures (timeout / refused / auth / host key / DNS)
#   5. Verifies and, if stopped, starts the EC2 services
#   6. Starts Docker Desktop, the deployment tunnel and the dev servers (never duplicated)
#   7. Verifies every integration through the running app and prints a readiness report
#
# Never prints secrets. Never creates AWS resources. Changes a security group only with
# -FixSecurityGroup AND your typed confirmation.
param(
  [string]$ControlIp,
  [string]$ControlInstanceId = 'i-06d802b2574f41f60',
  [string]$ManagedInstanceId = 'i-03c21afc862cc99ff',
  [string]$Region = 'ap-south-1',
  [string]$AwsProfile,
  [switch]$FixSecurityGroup,
  [ValidateSet('auto', 'direct', 'ssm')][string]$Access = 'auto',
  [switch]$CheckOnly,
  [switch]$NoBrowser
)

# Native programs report errors on stderr; with 'Stop' PowerShell 5.1 turns that into
# NativeCommandError. Every native call below goes through Invoke-Native instead.
$ErrorActionPreference = 'Continue'
$ProgressPreference = 'SilentlyContinue'

$Root = (Resolve-Path (Join-Path $PSScriptRoot '..\..')).Path
$SshConfig = Join-Path $env:USERPROFILE '.ssh\config'
$GitSsh = Join-Path $env:ProgramFiles 'Git\usr\bin\ssh.exe'
# Git for Windows' OpenSSH: the inbox Windows OpenSSH 9.5 client stalls intermittently.
$Ssh = if (Test-Path $GitSsh) { $GitSsh } else { (Get-Command ssh -ErrorAction SilentlyContinue).Source }
$Api = 'http://localhost:4000'

# --------------------------------------------------------------------------- report
$Results = New-Object System.Collections.ArrayList
function Add-Result([string]$Name, [string]$Status, [string]$Detail = '', [bool]$Required = $true) {
  [void]$Results.Add([pscustomobject]@{ Name = $Name; Status = $Status; Detail = $Detail; Required = $Required })
  $color = @{ OK = 'Green'; FAIL = 'Red'; WARN = 'Yellow'; SKIP = 'DarkGray' }[$Status]
  $line = '   [{0}] {1}' -f $Status, $Name
  if ($Detail) { $line += "  - $Detail" }
  Write-Host $line -ForegroundColor $color
}
function Write-Step([string]$Text) { Write-Host "`n== $Text" -ForegroundColor Cyan }
function Write-Hint([string]$Text) { Write-Host "          $Text" -ForegroundColor Gray }

# --------------------------------------------------------------------------- helpers
function ConvertTo-ArgString([string[]]$ArgList) {
  # Windows command-line quoting (CommandLineToArgvW rules).
  ($ArgList | ForEach-Object {
      if ($_ -eq '') { '""' }
      elseif ($_ -notmatch '[\s"]') { $_ }
      else { '"' + (($_ -replace '(\\*)"', '$1$1\"') -replace '(\\+)$', '$1$1') + '"' }
    }) -join ' '
}

function Invoke-Native([string]$File, [string[]]$ArgList, [int]$TimeoutSec = 30) {
  # Runs a program with a hard timeout and captured output; never throws.
  $psi = New-Object System.Diagnostics.ProcessStartInfo
  $psi.FileName = $File
  $psi.Arguments = ConvertTo-ArgString $ArgList
  $psi.UseShellExecute = $false
  $psi.RedirectStandardOutput = $true
  $psi.RedirectStandardError = $true
  $psi.RedirectStandardInput = $true
  $psi.CreateNoWindow = $true
  try {
    $p = [System.Diagnostics.Process]::Start($psi)
  } catch {
    return [pscustomobject]@{ Code = -1; Out = ''; Err = $_.Exception.Message; TimedOut = $false }
  }
  $p.StandardInput.Close()
  $outTask = $p.StandardOutput.ReadToEndAsync()
  $errTask = $p.StandardError.ReadToEndAsync()
  $timedOut = -not $p.WaitForExit($TimeoutSec * 1000)
  if ($timedOut) { try { $p.Kill() } catch { } ; [void]$p.WaitForExit(3000) }
  [pscustomobject]@{
    Code     = if ($timedOut) { -2 } else { $p.ExitCode }
    Out      = $outTask.Result.Trim()
    Err      = $errTask.Result.Trim()
    TimedOut = $timedOut
  }
}

function Test-Tcp([string]$HostName, [int]$Port, [int]$TimeoutMs = 6000) {
  $c = New-Object System.Net.Sockets.TcpClient
  try { return ($c.ConnectAsync($HostName, $Port).Wait($TimeoutMs) -and $c.Connected) } catch { return $false } finally { $c.Close() }
}

function Test-Port([int]$Port) {
  [bool](Get-NetTCPConnection -LocalAddress 127.0.0.1 -LocalPort $Port -State Listen -ErrorAction SilentlyContinue)
}

function Get-Http([string]$Url, [int]$TimeoutSec = 10) {
  try { return Invoke-RestMethod -Uri $Url -TimeoutSec $TimeoutSec } catch { return $null }
}

function Wait-Http([string]$Url, [int]$Seconds) {
  $deadline = (Get-Date).AddSeconds($Seconds)
  while ((Get-Date) -lt $deadline) {
    try { $r = Invoke-WebRequest -UseBasicParsing -Uri $Url -TimeoutSec 5; if ($r.StatusCode -lt 500) { return $true } } catch { }
    Start-Sleep -Seconds 2
  }
  return $false
}

function Get-SshFailure($R) {
  # Classify an ssh failure into something a person can act on.
  $e = "$($R.Err)"
  if ($R.TimedOut -or $e -match 'Connection timed out|Operation timed out|timed out') {
    return @{ Kind = 'timeout'; Text = 'network timeout (security group, firewall, wrong IP or stopped instance)' }
  }
  if ($e -match 'Connection refused') { return @{ Kind = 'refused'; Text = 'connection refused (sshd not running or wrong IP)' } }
  if ($e -match 'REMOTE HOST IDENTIFICATION HAS CHANGED') { return @{ Kind = 'hostkey-changed'; Text = 'host key changed for this IP' } }
  if ($e -match 'Host key verification failed') { return @{ Kind = 'hostkey'; Text = 'host key not trusted' } }
  if ($e -match 'Permission denied') { return @{ Kind = 'auth'; Text = 'authentication failed (key not accepted)' } }
  if ($e -match 'Could not resolve hostname') { return @{ Kind = 'dns'; Text = 'host name could not be resolved' } }
  if ($e -match 'kex_exchange|Connection reset|Connection closed') { return @{ Kind = 'transient'; Text = 'connection dropped during handshake' } }
  $first = ($e -split "`n")[0]
  return @{ Kind = 'other'; Text = $(if ($first) { $first } else { "exit code $($R.Code)" }) }
}

function Invoke-Ssh([string]$Alias, [string]$Command, [int]$TimeoutSec = 30, [switch]$AcceptNew, [int]$Attempts = 3) {
  # Retries only failures that can be temporary; auth and host-key errors are final.
  $opts = @('-o', 'BatchMode=yes', '-o', 'ConnectTimeout=8', '-o', 'ServerAliveInterval=5', '-o', 'ServerAliveCountMax=3')
  if ($AcceptNew) { $opts += @('-o', 'StrictHostKeyChecking=accept-new') }
  for ($i = 1; $i -le $Attempts; $i++) {
    $r = Invoke-Native $Ssh ($opts + @($Alias, $Command)) $TimeoutSec
    if ($r.Code -eq 0) { return $r }
    $f = Get-SshFailure $r
    $r | Add-Member -NotePropertyName Failure -NotePropertyValue $f -Force
    if ($f.Kind -notin @('timeout', 'transient')) { return $r }
    if ($i -lt $Attempts) { Start-Sleep -Seconds 3 }
  }
  return $r
}

function Test-IpInCidr([string]$Ip, [string]$Cidr) {
  $parts = $Cidr -split '/'
  $bits = if ($parts.Count -gt 1) { [int]$parts[1] } else { 32 }
  $toInt = { param($a) $b = ([System.Net.IPAddress]::Parse($a)).GetAddressBytes(); [Array]::Reverse($b); [BitConverter]::ToUInt32($b, 0) }
  $mask = if ($bits -eq 0) { [uint32]0 } else { [uint32]([math]::Pow(2, 32) - [math]::Pow(2, 32 - $bits)) }
  return ((& $toInt $Ip) -band $mask) -eq ((& $toInt $parts[0]) -band $mask)
}

function Get-PublicIp {
  foreach ($u in 'https://checkip.amazonaws.com', 'https://api.ipify.org') {
    try { $ip = (Invoke-RestMethod -Uri $u -TimeoutSec 8).ToString().Trim(); if ($ip -match '^\d{1,3}(\.\d{1,3}){3}$') { return $ip } } catch { }
  }
  return $null
}

function Get-SshHostName([string]$Alias) {
  if (-not (Test-Path $SshConfig)) { return $null }
  $inBlock = $false
  foreach ($l in Get-Content $SshConfig) {
    if ($l -match '^\s*Host\s+(.+)$') { $inBlock = ($Matches[1].Trim() -split '\s+') -contains $Alias; continue }
    if ($inBlock -and $l -match '^\s*HostName\s+(\S+)') { return $Matches[1] }
  }
  return $null
}

function Set-SshHostName([string]$Alias, [string]$NewHost) {
  # Changes only the HostName line of one Host block; keeps user, key and options.
  $backup = "$SshConfig.bak-$(Get-Date -Format yyyyMMdd-HHmmss)"
  Copy-Item $SshConfig $backup
  $inBlock = $false
  $out = foreach ($l in Get-Content $SshConfig) {
    if ($l -match '^\s*Host\s+(.+)$') { $inBlock = ($Matches[1].Trim() -split '\s+') -contains $Alias }
    if ($inBlock -and $l -match '^(\s*)HostName\s+\S+') { "$($Matches[1])HostName $NewHost" } else { $l }
  }
  Set-Content -Path $SshConfig -Value $out -Encoding ascii
  return $backup
}

# AWS CLI (optional) ----------------------------------------------------------------
$AwsReady = $false
# Found even in a shell opened before the CLI was installed (PATH not refreshed yet).
$AwsExe = (Get-Command aws -ErrorAction SilentlyContinue).Source
if (-not $AwsExe -and (Test-Path "$env:ProgramFiles\Amazon\AWSCLIV2\aws.exe")) { $AwsExe = "$env:ProgramFiles\Amazon\AWSCLIV2\aws.exe" }
$SsmPlugin = (Get-Command session-manager-plugin -ErrorAction SilentlyContinue).Source
if (-not $SsmPlugin) {
  foreach ($c in @("$env:LOCALAPPDATA\Programs\SessionManagerPlugin\bin\session-manager-plugin.exe",
                   "$env:ProgramFiles\Amazon\SessionManagerPlugin\bin\session-manager-plugin.exe")) {
    if (Test-Path $c) { $SsmPlugin = $c; break }
  }
}
# aws.exe (run by ssh's ProxyCommand, also from the backend and tunnel we start) must find the
# plugin on PATH even in a shell opened before the PATH change.
if ($SsmPlugin) {
  $pluginDir = Split-Path $SsmPlugin
  if (($env:Path -split ';') -notcontains $pluginDir) { $env:Path = "$env:Path;$pluginDir" }
}

function Invoke-Aws([string[]]$ArgList, [int]$TimeoutSec = 40) {
  if (-not $AwsExe) { return $null }
  $a = $ArgList + @('--region', $Region, '--output', 'json')
  if ($AwsProfile) { $a += @('--profile', $AwsProfile) }
  $r = Invoke-Native $AwsExe $a $TimeoutSec
  if ($r.Code -ne 0) { return $null }
  try { return ($r.Out | ConvertFrom-Json) } catch { return $null }
}

function Get-SshOption([string]$Alias, [string]$Key) {
  $inBlock = $false
  foreach ($l in Get-Content $SshConfig) {
    if ($l -match '^\s*Host\s+(.+)$') { $inBlock = ($Matches[1].Trim() -split '\s+') -contains $Alias; continue }
    if ($inBlock -and $l -match ('^\s*' + $Key + '\s+(.+)$')) { return $Matches[1].Trim() }
  }
  return $null
}

function Set-SshOption([string]$Alias, [string]$Key, [string]$Value) {
  # Adds, replaces or (with $null) removes one option line in one Host block; backup first.
  $backup = "$SshConfig.bak-$(Get-Date -Format yyyyMMdd-HHmmss)"
  Copy-Item $SshConfig $backup
  $inBlock = $false
  $done = $false
  $out = New-Object System.Collections.ArrayList
  foreach ($l in Get-Content $SshConfig) {
    if ($l -match '^\s*Host\s+(.+)$') {
      if ($inBlock -and -not $done -and $Value) { [void]$out.Add("  $Key $Value"); $done = $true }
      $inBlock = ($Matches[1].Trim() -split '\s+') -contains $Alias
      [void]$out.Add($l)
      continue
    }
    if ($inBlock -and $l -match ('^\s*' + $Key + '\s+')) {
      if ($Value -and -not $done) { [void]$out.Add("  $Key $Value"); $done = $true }
      continue
    }
    [void]$out.Add($l)
  }
  if ($inBlock -and -not $done -and $Value) { [void]$out.Add("  $Key $Value") }
  Set-Content -Path $SshConfig -Value $out -Encoding ascii
  return $backup
}

function Get-ShortPath([string]$Path) {
  # 8.3 path without spaces, so the shell that runs ProxyCommand needs no quoting.
  try { return ((New-Object -ComObject Scripting.FileSystemObject).GetFile($Path).ShortPath -replace '\\', '/') } catch { return ($Path -replace '\\', '/') }
}

# =================================================================================
Write-Host 'CodigoFlow demo launcher' -ForegroundColor Cyan
if ($CheckOnly) { Write-Host '(check-only mode: nothing will be started or changed)' -ForegroundColor DarkGray }
if (-not $Ssh) { Write-Host 'No OpenSSH client found (install Git for Windows).' -ForegroundColor Red; exit 1 }

# 1. EC2 discovery --------------------------------------------------------------
Write-Step 'AWS EC2'
$MyIp = Get-PublicIp
if ($MyIp) { Add-Result 'Laptop public IP detected' 'OK' $MyIp $false } else { Add-Result 'Laptop public IP detected' 'WARN' 'could not reach an IP echo service' $false }

$Ec2 = $null
$ControlSgIds = @()
if ($AwsExe) {
  $id = Invoke-Aws @('sts', 'get-caller-identity') 30
  if ($id) {
    $AwsReady = $true
    Add-Result 'AWS CLI signed in' 'OK' ($id.Arn -replace '^arn:aws:[^:]+::\d+:', '') $false
    $Ec2 = Invoke-Aws @('ec2', 'describe-instances', '--instance-ids', $ControlInstanceId, $ManagedInstanceId)
    if (-not $Ec2) { Add-Result 'EC2 lookup' 'WARN' 'signed in, but ec2:DescribeInstances was denied or failed' $false }
  } else {
    Add-Result 'AWS CLI credentials' 'SKIP' 'not signed in: run "aws configure sso" (docs\DEMO_CHECKLIST.md > AWS CLI setup)' $false
  }
} else {
  Add-Result 'AWS CLI' 'SKIP' 'not installed: winget install -e --id Amazon.AWSCLI (enables automatic IP lookup)' $false
}

$DetectedIp = $null
if ($Ec2) {
  $instances = @($Ec2.Reservations | ForEach-Object { $_.Instances })
  $status = Invoke-Aws @('ec2', 'describe-instance-status', '--include-all-instances', '--instance-ids', $ControlInstanceId, $ManagedInstanceId)
  foreach ($pair in @(@('control', $ControlInstanceId), @('managed', $ManagedInstanceId))) {
    $inst = $instances | Where-Object { $_.InstanceId -eq $pair[1] }
    if (-not $inst) { Add-Result "EC2 $($pair[0]) node" 'FAIL' "instance $($pair[1]) not found in $Region"; continue }
    $state = $inst.State.Name
    $st = @($status.InstanceStatuses) | Where-Object { $_.InstanceId -eq $pair[1] }
    $health = if ($st) { "system $($st.SystemStatus.Status), instance $($st.InstanceStatus.Status)" } else { 'no status' }
    if ($state -eq 'running') {
      $ok = (-not $st) -or ($st.SystemStatus.Status -in 'ok', 'initializing' -and $st.InstanceStatus.Status -in 'ok', 'initializing')
      Add-Result "EC2 $($pair[0]) node running" $(if ($ok) { 'OK' } else { 'WARN' }) $health
    } else {
      Add-Result "EC2 $($pair[0]) node running" 'FAIL' "state: $state"
      Write-Hint "Start it: AWS console > EC2 > Instances > $($pair[1]) > Instance state > Start"
    }
    if ($pair[0] -eq 'control') {
      $DetectedIp = $inst.PublicIpAddress
      $ControlSgIds = @($inst.SecurityGroups | ForEach-Object { $_.GroupId })
    }
  }
}

# 2. Control IP + SSH config ---------------------------------------------------------
Write-Step 'SSH configuration'
$CurrentHost = Get-SshHostName 'codigoflow-control'
$TargetIp = if ($ControlIp) { $ControlIp } elseif ($DetectedIp) { $DetectedIp } else { $CurrentHost }
$source = if ($ControlIp) { '-ControlIp' } elseif ($DetectedIp) { 'AWS (instance ID)' } else { '~/.ssh/config (not verified: no AWS CLI)' }
if (-not $TargetIp) {
  Add-Result 'Control public IP' 'FAIL' 'unknown: pass -ControlIp <IP from the EC2 console>'
} elseif ($TargetIp -notmatch '^\d{1,3}(\.\d{1,3}){3}$') {
  Add-Result 'Control public IP' 'FAIL' "'$TargetIp' is not an IPv4 address"
  $TargetIp = $null
} else {
  Add-Result 'Control public IP' $(if ($ControlIp -or $DetectedIp) { 'OK' } else { 'WARN' }) "$TargetIp from $source" $false
  if (-not $CurrentHost) {
    Add-Result 'SSH configuration' 'FAIL' "no 'Host codigoflow-control' block in $SshConfig"
  } elseif ($CurrentHost -ne $TargetIp) {
    if ($CheckOnly) {
      Add-Result 'SSH configuration' 'WARN' "points at $CurrentHost, EC2 is $TargetIp (not changed: -CheckOnly)"
    } else {
      $bk = Set-SshHostName 'codigoflow-control' $TargetIp
      Add-Result 'SSH configuration updated' 'OK' "$CurrentHost -> $TargetIp (backup: $(Split-Path $bk -Leaf))"
    }
  } else {
    Add-Result 'SSH configuration' 'OK' "codigoflow-control -> $TargetIp" $false
  }
}

# 3. Security group (AWS CLI) ---------------------------------------------------------
if ($AwsReady -and $MyIp -and $ControlSgIds.Count -gt 0) {
  $sgs = Invoke-Aws (@('ec2', 'describe-security-groups', '--group-ids') + $ControlSgIds)
  $allowed = $false
  foreach ($sg in @($sgs.SecurityGroups)) {
    foreach ($perm in @($sg.IpPermissions)) {
      $coversSsh = ($perm.IpProtocol -eq '-1') -or ($perm.IpProtocol -eq 'tcp' -and $perm.FromPort -le 22 -and $perm.ToPort -ge 22)
      if (-not $coversSsh) { continue }
      foreach ($range in @($perm.IpRanges)) { if ($range.CidrIp -and (Test-IpInCidr $MyIp $range.CidrIp)) { $allowed = $true } }
    }
  }
  if ($allowed) {
    Add-Result 'Security group allows your IP for SSH' 'OK' "$MyIp in $($ControlSgIds -join ',')"
  } else {
    Add-Result 'Security group allows your IP for SSH' 'WARN' "$MyIp is not allowed on port 22 ($($ControlSgIds -join ','))" $false
    $sgId = $ControlSgIds[0]
    Write-Hint "Fix: EC2 > Security Groups > $sgId > Edit inbound rules > Add rule:"
    Write-Hint "     Type SSH, Port 22, Source Custom $MyIp/32, Description CodigoFlow-laptop"
    if ($FixSecurityGroup -and -not $CheckOnly) {
      $answer = Read-Host "Add inbound SSH (tcp/22) from $MyIp/32 to $sgId now? Type yes to confirm"
      if ($answer -eq 'yes') {
        $perm = "IpProtocol=tcp,FromPort=22,ToPort=22,IpRanges=[{CidrIp=$MyIp/32,Description=CodigoFlow-laptop-$(Get-Date -Format yyyyMMdd)}]"
        $r = Invoke-Native 'aws' @('ec2', 'authorize-security-group-ingress', '--group-id', $sgId, '--ip-permissions', $perm, '--region', $Region) 40
        if ($r.Code -eq 0) { Add-Result 'Security group rule added' 'OK' "$MyIp/32 on $sgId" $false } else { Add-Result 'Security group rule added' 'FAIL' (($r.Err -split "`n")[0]) }
      } else {
        Write-Hint 'Not changed.'
      }
    } else {
      Write-Hint 'Or re-run with -FixSecurityGroup to add exactly that rule after confirmation.'
    }
  }
}

# 4. SSH connectivity --------------------------------------------------------------
Write-Step 'SSH connectivity (laptop -> control -> managed over private IP)'
$ControlOk = $false
$ManagedOk = $false
$UseSsm = $false
$DirectOk = $false
$SsmReady = $false
$SsmReason = $null

# Pin the control node's host key to the alias, not to an IP that changes on stop/start.
if (-not $CheckOnly -and (Get-SshOption 'codigoflow-control' 'HostKeyAlias') -ne 'codigoflow-control') {
  [void](Set-SshOption 'codigoflow-control' 'HostKeyAlias' 'codigoflow-control')
}

# Session Manager (preferred): AWS CLI signed in + plugin + control node Online in SSM.
if ($Access -ne 'direct') {
  if (-not $AwsReady) { $SsmReason = 'AWS CLI not signed in' }
  elseif (-not $SsmPlugin) { $SsmReason = 'Session Manager plugin not installed' }
  else {
    $info = Invoke-Aws @('ssm', 'describe-instance-information', '--filters', "Key=InstanceIds,Values=$ControlInstanceId")
    if (-not $info) { $SsmReason = 'ssm:DescribeInstanceInformation denied or failed' }
    elseif (@($info.InstanceInformationList | Where-Object { $_.PingStatus -eq 'Online' }).Count -eq 0) {
      $SsmReason = 'control node not Online in Systems Manager (IAM role attached? instance running?)'
    } else { $SsmReady = $true }
  }
}

$currentProxy = Get-SshOption 'codigoflow-control' 'ProxyCommand'
if ($SsmReady) {
  $UseSsm = $true
  $proxy = '{0} ssm start-session --target {1} --document-name AWS-StartSSHSession --parameters portNumber=%p --region {2}' -f (Get-ShortPath $AwsExe), $ControlInstanceId, $Region
  if ($AwsProfile) { $proxy += " --profile $AwsProfile" }
  if ($currentProxy -ne $proxy -and -not $CheckOnly) { [void](Set-SshOption 'codigoflow-control' 'ProxyCommand' $proxy) }
  Add-Result 'Access path' 'OK' 'AWS Session Manager by instance ID (no inbound SSH, no IP needed)' $false
} else {
  if ($Access -eq 'ssm') { Add-Result 'Session Manager' 'FAIL' $SsmReason }
  # Fall back to direct SSH: drop a Session Manager proxy that cannot work right now.
  if ($currentProxy -match 'ssm start-session' -and -not $CheckOnly) { [void](Set-SshOption 'codigoflow-control' 'ProxyCommand' $null) }
  if ($TargetIp -and $Access -ne 'ssm') { $DirectOk = (Test-Tcp $TargetIp 22 10000) -or (Test-Tcp $TargetIp 22 10000) }
  if ($Access -eq 'auto') {
    Add-Result 'Access path' 'WARN' "direct SSH fallback (Session Manager unavailable: $SsmReason)" $false
  }
}

if ($TargetIp -or $UseSsm) {
  if (-not $UseSsm -and -not $DirectOk) {
    Add-Result 'SSH to control node' 'FAIL' "TCP port 22 on $TargetIp timed out"
    if (Test-Tcp 'github.com' 22 6000) {
      Write-Hint 'Your network allows outbound SSH (github.com:22 works), so the EC2 side is dropping it:'
      Write-Hint "  * most likely the control node security group does not allow your current IP $MyIp"
      Write-Hint '    (mobile hotspots change IP often; see docs\DEMO_CHECKLIST.md > Security group)'
      Write-Hint '  * or the instance is stopped / the public IP changed (check the EC2 console;'
      Write-Hint '    re-run with -ControlIp <IP> if you cannot use the AWS CLI)'
    } else {
      Write-Hint 'Your network blocks outbound SSH (github.com:22 also fails). Use another network or hotspot.'
    }
  } else {
    $c = Invoke-Ssh 'codigoflow-control' 'hostname' 30 -AcceptNew
    if ($c.Code -eq 0) {
      $ControlOk = $true
      Add-Result 'SSH to control node' 'OK' $c.Out
    } else {
      Add-Result 'SSH to control node' 'FAIL' $c.Failure.Text
      switch ($c.Failure.Kind) {
        'auth' { Write-Hint 'Check IdentityFile for codigoflow-control in ~/.ssh/config points at the right .pem.' }
        'hostkey-changed' { Write-Hint "AWS reused this IP for another host, or the host changed. If you trust it: ssh-keygen -R $TargetIp" }
        'refused' { Write-Hint 'The IP answers but sshd does not: wrong IP, or the instance is still booting. Wait 1 minute and retry.' }
        default { Write-Hint 'Retry in a minute; check the instance in the EC2 console.' }
      }
    }
  }
}
if ($ControlOk) {
  $m = Invoke-Ssh 'codigoflow-managed' 'hostname' 40
  if ($m.Code -eq 0) { $ManagedOk = $true; Add-Result 'SSH to managed node (private IP via control)' 'OK' $m.Out }
  else { Add-Result 'SSH to managed node (private IP via control)' 'FAIL' $m.Failure.Text }
} else {
  Add-Result 'SSH to managed node (private IP via control)' 'SKIP' 'needs SSH to the control node'
}

# 5. EC2 services ------------------------------------------------------------------
Write-Step 'EC2 services'
$Units = @('codigoflow-api', 'puppetserver', 'nagios4', 'codigoflow-puppet-tunnel')
$UnitLabel = @{ 'codigoflow-api' = 'FastAPI service'; 'puppetserver' = 'Puppet Server'; 'nagios4' = 'Nagios'; 'codigoflow-puppet-tunnel' = 'Puppet agent tunnel' }
function Get-UnitStates {
  $r = Invoke-Ssh 'codigoflow-control' ('for s in {0}; do echo $s=$(systemctl is-active $s); done' -f ($Units -join ' ')) 30
  $map = @{}
  foreach ($line in ($r.Out -split "`r?`n")) { if ($line -match '^(\S+)=(\S+)$') { $map[$Matches[1]] = $Matches[2] } }
  return $map
}
if ($ControlOk) {
  $states = Get-UnitStates
  $stopped = @($Units | Where-Object { $states[$_] -ne 'active' })
  if ($stopped.Count -gt 0 -and -not $CheckOnly) {
    Write-Host "   starting: $($stopped -join ', ') (Puppet Server can take about a minute)"
    $cmd = 'sudo -n systemctl start {0}; for i in $(seq 1 40); do ss -ltn | grep -q :8140 && break; sleep 3; done' -f ($stopped -join ' ')
    [void](Invoke-Ssh 'codigoflow-control' $cmd 180 -Attempts 1)
    if ($stopped -contains 'puppetserver') { [void](Invoke-Ssh 'codigoflow-control' 'sudo -n systemctl restart codigoflow-puppet-tunnel' 30 -Attempts 1) }
    $states = Get-UnitStates
  }
  foreach ($u in $Units) {
    if ($states[$u] -eq 'active') { Add-Result $UnitLabel[$u] 'OK' "$u active" }
    else { Add-Result $UnitLabel[$u] 'FAIL' "$u $($states[$u])"; Write-Hint "Logs: ssh codigoflow-control sudo journalctl -u $u -n 30" }
  }
  $h = Invoke-Ssh 'codigoflow-control' 'curl -s -m 5 http://127.0.0.1:8000/health' 20
  if ($h.Out -match 'healthy') { Add-Result 'FastAPI health on EC2 (127.0.0.1:8000 only)' 'OK' }
  else { Add-Result 'FastAPI health on EC2 (127.0.0.1:8000 only)' 'FAIL' 'no healthy answer on 127.0.0.1:8000' }
} else {
  foreach ($u in $Units) { Add-Result $UnitLabel[$u] 'SKIP' 'needs SSH to the control node' }
}
if ($ManagedOk) {
  $md = Invoke-Ssh 'codigoflow-managed' 'echo docker=$(systemctl is-active docker); echo nginx=$(curl -s -o /dev/null -m 5 -w %{http_code} http://127.0.0.1:8080/); echo puppet8140=$(ss -ltn | grep -c 127.0.0.1:8140)' 40
  $kv = @{}
  foreach ($line in ($md.Out -split "`r?`n")) { if ($line -match '^(\w+)=(.*)$') { $kv[$Matches[1]] = $Matches[2].Trim() } }
  if ($kv['docker'] -eq 'active') { Add-Result 'Docker Engine on managed node' 'OK' } else { Add-Result 'Docker Engine on managed node' 'FAIL' "docker $($kv['docker'])" }
  if ($kv['nginx'] -eq '200') { Add-Result 'Nginx on managed node (127.0.0.1:8080)' 'OK' 'HTTP 200' $false } else { Add-Result 'Nginx on managed node (127.0.0.1:8080)' 'WARN' "HTTP $($kv['nginx']) (run Deploy to start it)" $false }
  if ([int]("0$($kv['puppet8140'])") -gt 0) { Add-Result 'Puppet Server reachable from managed node' 'OK' 'via reverse tunnel' } else { Add-Result 'Puppet Server reachable from managed node' 'FAIL' 'no listener on managed 127.0.0.1:8140' }
}

# 6. Local services ----------------------------------------------------------------
Write-Step 'Local services'
$dv = Invoke-Native 'docker' @('version', '--format', '{{.Server.Version}}') 20
if ($dv.Code -ne 0 -and -not $CheckOnly) {
  $dd = Join-Path $env:ProgramFiles 'Docker\Docker\Docker Desktop.exe'
  if (Test-Path $dd) {
    Write-Host '   starting Docker Desktop...'
    Start-Process $dd
    $deadline = (Get-Date).AddSeconds(150)
    do { Start-Sleep 5; $dv = Invoke-Native 'docker' @('version', '--format', '{{.Server.Version}}') 20 } until ($dv.Code -eq 0 -or (Get-Date) -gt $deadline)
  }
}
if ($dv.Code -eq 0) { Add-Result 'Docker Desktop' 'OK' "engine $($dv.Out)" } else { Add-Result 'Docker Desktop' 'FAIL' 'engine not running (start Docker Desktop)' }

# The tunnel watchdog is always wanted: it adopts a tunnel that is already listening (even one
# started by hand) while /health answers and replaces it when it goes stale. A named mutex in
# tunnel.ps1 makes a second copy exit immediately, so starting it again is safe.
$watchdogRunning = [bool](Get-CimInstance Win32_Process -Filter "Name='powershell.exe'" -ErrorAction SilentlyContinue |
  Where-Object { $_.CommandLine -match 'tunnel\.ps1' })
if ($watchdogRunning) {
  Add-Result 'Deployment tunnel watchdog' 'OK' 'already running (adopts/replaces stale tunnels)' $false
} elseif ($ControlOk -and -not $CheckOnly) {
  Start-Process powershell -ArgumentList '-NoProfile', '-ExecutionPolicy', 'Bypass', '-NoExit', '-File', (Join-Path $PSScriptRoot 'tunnel.ps1') -WindowStyle Minimized
  Write-Host '   tunnel watchdog window opened (minimized; checks /health and reconnects automatically)'
} elseif ($CheckOnly) {
  Add-Result 'Deployment tunnel watchdog' 'WARN' 'not running (a normal start launches it)' $false
}
if ($ControlOk -and (Wait-Http 'http://127.0.0.1:18000/health' 30)) { Add-Result 'Deployment tunnel 18000 -> EC2 8000' 'OK' }
elseif ($ControlOk) { Add-Result 'Deployment tunnel 18000 -> EC2 8000' 'FAIL' 'no answer on 127.0.0.1:18000/health' }
else { Add-Result 'Deployment tunnel 18000 -> EC2 8000' 'SKIP' 'needs SSH to the control node' }

$serverUp = Test-Port 4000
$clientUp = Test-Port 5173
$npmScript = if (-not $serverUp -and -not $clientUp) { 'dev' } elseif (-not $serverUp) { 'dev:server' } elseif (-not $clientUp) { 'dev:client' } else { $null }
if ($npmScript -and -not $CheckOnly) {
  Start-Process powershell -ArgumentList '-NoProfile', '-NoExit', '-Command', "Set-Location '$Root'; npm run $npmScript"
  Write-Host "   'npm run $npmScript' starting in a new window..."
}
if (Wait-Http "$Api/api/health" 90) { Add-Result 'Express backend' 'OK' $Api } else { Add-Result 'Express backend' 'FAIL' 'no answer on :4000 (check the npm window)' }
if (Wait-Http 'http://localhost:5173' 60) { Add-Result 'React frontend' 'OK' 'http://localhost:5173' } else { Add-Result 'React frontend' 'FAIL' 'no answer on :5173' }

# 7. Integrations through the app ----------------------------------------------------
Write-Step 'Integrations (live, through the running app)'
$backendUp = ($Results | Where-Object { $_.Name -eq 'Express backend' -and $_.Status -eq 'OK' }) -ne $null
if ($backendUp) {
  $s = Get-Http "$Api/api/integrations/status?refresh=1" 90
  if ($s) {
    $d = $s.data
    foreach ($pair in @(@('terraform', 'Terraform'), @('ansible', 'Ansible'), @('puppet', 'Puppet (CLI + Puppet Server)'), @('nagios', 'Nagios Core'))) {
      $v = $d.($pair[0])
      $detail = if ($v.version) { $v.version } else { $v.error }
      Add-Result $pair[1] $(if ($v.state -eq 'connected') { 'OK' } else { 'FAIL' }) $detail
    }
    if ($d.github.state -eq 'connected') { Add-Result 'GitHub' 'OK' '' $false } else { Add-Result 'GitHub' 'WARN' 'public API only (add GITHUB_TOKEN for higher limits)' $false }
  } else {
    Add-Result 'Integration status' 'FAIL' '/api/integrations/status did not answer'
  }

  $pa = Get-Http "$Api/api/devops/puppet/agents" 60
  if ($pa -and $pa.data.certificates.available) {
    $signed = @($pa.data.certificates.certificates | Where-Object { $_.state -eq 'signed' }).Count
    $pending = @($pa.data.certificates.certificates | Where-Object { $_.state -eq 'requested' }).Count
    $want = @($pa.data.nodes).Count
    $st = if ($signed -ge $want -and $pending -eq 0) { 'OK' } elseif ($signed -gt 0) { 'WARN' } else { 'FAIL' }
    Add-Result 'Puppet agent certificates' $st "$signed signed / $want nodes, $pending pending"
  } else {
    Add-Result 'Puppet agent certificates' 'FAIL' 'CA list unavailable'
  }

  $ng = Get-Http "$Api/api/devops/nagios/status" 60
  if ($ng -and -not $ng.data.isSampleData -and $ng.data.statusFileExists) {
    $sv = Get-Http "$Api/api/devops/nagios/services" 60
    $bad = @($sv.data | Where-Object { $_.stateLabel -ne 'OK' })
    $detail = "$($ng.data.hostCount) hosts, $($ng.data.serviceCount) services"
    if ($bad.Count -gt 0) { $detail += "; problems: " + (($bad | ForEach-Object { "$($_.host_name)/$($_.service_description)=$($_.stateLabel)" }) -join ', ') }
    Add-Result 'Nagios live monitoring' $(if ($bad.Count -eq 0) { 'OK' } else { 'WARN' }) $detail
  } elseif ($ng -and $ng.data.isSampleData) {
    Add-Result 'Nagios live monitoring' 'FAIL' 'showing sample data (set NAGIOS_STATUS_FILE in server\.env)'
  } else {
    Add-Result 'Nagios live monitoring' 'FAIL' $(if ($ng) { $ng.data.statusError } else { 'no answer' })
  }

  $dep = Get-Http "$Api/api/devops/deployment/status" 30
  if ($dep -and $dep.data.state -eq 'ready') { Add-Result 'Deployment API authentication' 'OK' "$($dep.data.latencyMs) ms" }
  else { Add-Result 'Deployment API authentication' 'FAIL' $(if ($dep) { "$($dep.data.state): $($dep.data.message)" } else { 'no answer' }) }

  $dk = Get-Http "$Api/api/docker/status" 30
  if ($dk -and $dk.data.available) { Add-Result 'Docker integration (app)' 'OK' $dk.data.version } else { Add-Result 'Docker integration (app)' 'FAIL' 'app cannot reach the Docker engine' }

  $aiStatus = Get-Http "$Api/api/ai/status" 20
  $providers = if ($aiStatus) { @($aiStatus.data.providers | ForEach-Object { $_.id }) } else { @() }
  if ($providers.Count -eq 0) { Add-Result 'AI providers' 'FAIL' 'none configured in server\.env' }
  $aiOk = 0
  foreach ($p in $providers) {
    $t = Get-Http "$Api/api/ai/connection?provider=$p" 90
    if ($t -and $t.data.ok) { $aiOk++; Add-Result "AI provider: $p" 'OK' $t.data.model $false }
    else { Add-Result "AI provider: $p" 'WARN' $(if ($t) { "$($t.data.error) (provider-side; retry later)" } else { 'no answer' }) $false }
  }
  if ($providers.Count -gt 0) {
    Add-Result 'AI providers' $(if ($aiOk -gt 0) { 'OK' } else { 'FAIL' }) "$aiOk of $($providers.Count) answering"
  }
} else {
  Add-Result 'Integrations' 'SKIP' 'backend is not running'
}

# 8. Report -------------------------------------------------------------------------
Write-Step 'Readiness report'
foreach ($r in $Results) {
  $color = @{ OK = 'Green'; FAIL = 'Red'; WARN = 'Yellow'; SKIP = 'DarkGray' }[$r.Status]
  Write-Host ('   [{0,-4}] {1}' -f $r.Status, $r.Name) -ForegroundColor $color
}
$failed = @($Results | Where-Object { $_.Required -and $_.Status -in 'FAIL', 'SKIP' })
$warnings = @($Results | Where-Object { $_.Status -eq 'WARN' })

if ($failed.Count -eq 0) {
  if ($warnings.Count -eq 0) {
    Write-Host "`nREADY - PROJECT READY FOR DEMONSTRATION" -ForegroundColor Green
  } else {
    Write-Host "`nREADY WITH WARNINGS - every required check passed; optional items degraded:" -ForegroundColor Yellow
    foreach ($w in $warnings) { Write-Host ("   - {0}{1}" -f $w.Name, $(if ($w.Detail) { ": $($w.Detail)" } else { '' })) -ForegroundColor Yellow }
  }
  if (-not $NoBrowser -and -not $CheckOnly) { Start-Process 'http://localhost:5173' }
  Write-Host 'Demo steps: docs\DEMO_CHECKLIST.md' -ForegroundColor Cyan
  exit 0
}

Write-Host "`nNOT READY for the full cloud demonstration" -ForegroundColor Red
$sshFail = $Results | Where-Object { $_.Name -eq 'SSH to control node' -and $_.Status -eq 'FAIL' }
if ($sshFail -or (-not $TargetIp -and -not $UseSsm)) {
  # Every EC2 integration depends on this one link; listing each would bury the cause.
  $why = if ($sshFail) { $sshFail.Detail } else { 'control public IP unknown' }
  Write-Host "   Root cause: no SSH to the control node ($why)." -ForegroundColor Red
  Write-Host "   Terraform, Ansible, Puppet, Nagios and FastAPI all run there and recover once SSH works." -ForegroundColor Red
  $failed = @($failed | Where-Object { $_.Detail -notmatch 'needs SSH to the control node|Control node unavailable|CA list unavailable|Cannot reach 127\.0\.0\.1:18000' -and $_.Name -ne 'SSH to control node' })
}
foreach ($f in $failed) { Write-Host ("   - {0}{1}" -f $f.Name, $(if ($f.Detail) { ": $($f.Detail)" } else { '' })) -ForegroundColor Red }

# What still works without AWS, so the demo can continue with clearly labelled history.
$local = @($Results | Where-Object { $_.Status -eq 'OK' -and $_.Name -in 'Express backend', 'React frontend', 'Docker Desktop', 'Docker integration (app)', 'AI providers' } | ForEach-Object { $_.Name })
if ($local.Count -gt 0) {
  Write-Host "`n   Working locally now: $($local -join ', ') (plus SQLite, Git, Workflow Builder and Execution History)." -ForegroundColor Yellow
  Write-Host '   Recorded evidence of earlier live cloud runs (labelled HISTORICAL): docs\demo-evidence\' -ForegroundColor Yellow
  if (-not $NoBrowser -and -not $CheckOnly -and ($Results | Where-Object { $_.Name -eq 'React frontend' -and $_.Status -eq 'OK' })) { Start-Process 'http://localhost:5173' }
}
Write-Host 'Troubleshooting: docs\DEMO_CHECKLIST.md' -ForegroundColor Cyan
exit 1
