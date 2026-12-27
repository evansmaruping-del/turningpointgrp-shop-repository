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
  try { Invoke-RestMethod 'http://127.0.0.1:3000/api/status' -TimeoutSec 5 } catch { $null }
}
function Start-Tippy {
  Start-ScheduledTask -TaskName $TaskName
  foreach ($i in 1..30) { Start-Sleep -Seconds 1; $s = Get-TippyStatus; if ($s) { return $s } }
  throw "Tippy Print did not start. Look in $Root\server.log"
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
