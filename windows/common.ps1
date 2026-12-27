$ErrorActionPreference = 'Stop'
$TaskName = 'Tippy Print'
$App = Join-Path $env:ProgramFiles 'TippyPrint'
$Root = Join-Path $env:ProgramData 'TippyPrint'
$Data = Join-Path $Root 'data'
$EnvFile = Join-Path $App '.env'

function Stop-Tippy {
  if (Get-ScheduledTask -TaskName $TaskName -ErrorAction SilentlyContinue) { Stop-ScheduledTask -TaskName $TaskName }
  # Only this system's own processes, recognised by their folder.
  Get-CimInstance Win32_Process | Where-Object { $_.Name -in 'cmd.exe', 'node.exe' -and $_.CommandLine -like '*\TippyPrint\*' -and ($_.CommandLine -like '*run.cmd*' -or $_.CommandLine -like '*index.js*') } |
    Sort-Object Name | ForEach-Object { Stop-Process -Id $_.ProcessId -Force -ErrorAction SilentlyContinue }
  Start-Sleep -Seconds 2
}
function Get-TippyStatus {
  # Straight to this computer, also when Windows is set to use a proxy.
  $proxy = [Net.WebRequest]::DefaultWebProxy; [Net.WebRequest]::DefaultWebProxy = $null
  try { Invoke-RestMethod 'http://127.0.0.1:3000/api/status' -TimeoutSec 5 } catch { $null } finally { [Net.WebRequest]::DefaultWebProxy = $proxy }
}
function Start-Tippy([int]$Seconds = 120) {
  Write-Host 'Starting Tippy Print. The first start can take a minute or two...'
  Start-ScheduledTask -TaskName $TaskName
  $end = (Get-Date).AddSeconds($Seconds)
  while ((Get-Date) -lt $end) { Start-Sleep -Seconds 1; $s = Get-TippyStatus; if ($s) { return $s } }
  Show-Problem
  throw 'Tippy Print did not start. Send a photo of this window to get help.'
}
# What a helper needs to see. The setup code and the audit key are never shown.
function Show-Problem {
  Write-Host "`n--- What went wrong ---" -ForegroundColor Yellow
  $t = Get-ScheduledTask -TaskName $TaskName -ErrorAction SilentlyContinue
  if ($t) { Write-Host ('Task: {0}, last result {1}' -f $t.State, ($t | Get-ScheduledTaskInfo).LastTaskResult) } else { Write-Host 'Task: not registered' }
  $c = Get-NetTCPConnection -LocalPort 3000 -State Listen -ErrorAction SilentlyContinue | Select-Object -First 1
  if ($c) { Write-Host ('Port 3000: used by {0}' -f (Get-Process -Id $c.OwningProcess -ErrorAction SilentlyContinue).ProcessName) } else { Write-Host 'Port 3000: nothing is answering' }
  $log = Join-Path $Root 'server.log'
  if (Test-Path $log) { Get-Content $log -Tail 40 | Where-Object { $_.Trim() -and $_ -notmatch 'setup code' } | Select-Object -Last 18 | ForEach-Object { Write-Host $_ } } else { Write-Host 'Log: the program never started' }
  Write-Host "-----------------------`n" -ForegroundColor Yellow
}
function Protect-Path($path, [switch]$Folder) {
  # Windows itself and administrators only (well-known ids, so any Windows language works).
  $r = if ($Folder) { '(OI)(CI)F' } else { 'F' }
  icacls $path /inheritance:r /grant:r "*S-1-5-18:$r" "*S-1-5-32-544:$r" | Out-Null
  if ($LASTEXITCODE) { throw "Could not protect $path" }
}
function Set-EnvValue($name, $value) {
  $lines = @(Get-Content $EnvFile | Where-Object { $_ -notlike "$name=*" }) + "$name=$value"
  [IO.File]::WriteAllLines($EnvFile, $lines)
}
