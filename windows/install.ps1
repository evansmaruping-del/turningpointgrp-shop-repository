param([string]$BackupCopy, [switch]$Unattended)
. (Join-Path $PSScriptRoot 'common.ps1')
$Source = Split-Path $PSScriptRoot

function Find-Node {
  foreach ($c in @((Get-Command node.exe -ErrorAction SilentlyContinue).Source, (Join-Path $env:ProgramFiles 'nodejs\node.exe'))) {
    if ($c -and (Test-Path $c) -and [int]((& $c --version).TrimStart('v').Split('.')[0]) -ge 22) { return $c }
  }
}
try {
  Write-Host "`nTippy Print: installing on this computer`n" -ForegroundColor Cyan
  $once = New-Object Threading.Mutex($false, 'Global\TippyPrintInstall')
  try { $mine = $once.WaitOne(0) } catch [Threading.AbandonedMutexException] { $mine = $true }
  if (-not $mine) { throw 'The installer is already open in another window. Finish or close that one first.' }
  $node = Find-Node
  if (-not $node -and (Get-Command winget.exe -ErrorAction SilentlyContinue)) {
    Write-Host 'Installing Node.js, which the system runs on...'
    winget install --id OpenJS.NodeJS.LTS --exact --scope machine --accept-source-agreements --accept-package-agreements
    $node = Find-Node
  }
  if (-not $node) { throw 'Node.js 22 or newer is needed. Install the LTS version from https://nodejs.org, then run this again.' }

  $update = Test-Path (Join-Path $Data 'tippy.db')
  Stop-Tippy
  if (-not $update -and (Get-NetTCPConnection -LocalPort 3000 -State Listen -ErrorAction SilentlyContinue)) { throw 'Another program is using port 3000. If the demonstration is running, close it and run this again.' }
  if ($update) {
    Write-Host 'Updating. Saving a backup first...'
    Push-Location $App; & $node scripts\backup.js; $code = $LASTEXITCODE; Pop-Location
    if ($code) { throw 'The backup failed, so nothing was changed.' }
  }

  if ((Resolve-Path $Source).Path -ne $App) {
    robocopy $Source $App /MIR /XD .git .github node_modules data data-demo /XF .env /NFL /NDL /NJH /NJS /NP | Out-Null
    if ($LASTEXITCODE -ge 8) { throw 'Could not copy the files.' }
  }
  Write-Host 'Downloading the parts it needs (internet required)...'
  Push-Location $App
  & (Join-Path (Split-Path $node) 'npm.cmd') ci --omit=dev --no-fund --no-audit
  $code = $LASTEXITCODE; Pop-Location
  if ($code) { throw 'The download failed. Check the internet connection and run this again.' }
  Write-Host "Checking that it can run here (Node.js $(& $node --version))..."
  & $node (Join-Path $App 'windows\check.mjs')
  if ($LASTEXITCODE) { throw 'This computer stopped a part of Tippy Print from running. Send a photo of this window to get help.' }

  New-Item -ItemType Directory -Force $Data | Out-Null
  Protect-Path $Root -Folder
  if (-not (Test-Path $EnvFile)) {
    $rng = [Security.Cryptography.RandomNumberGenerator]::Create()
    $hex = { param($n) $b = New-Object byte[] $n; $rng.GetBytes($b); -join ($b | ForEach-Object { $_.ToString('x2') }) }
    # 127.0.0.1: other devices on the shop Wi-Fi cannot reach the system directly.
    [IO.File]::WriteAllLines($EnvFile, @('PORT=3000', 'HOST=127.0.0.1', 'PUBLIC_URL=http://localhost:3000', "DATA_DIR=$Data", "AUDIT_KEY=$(& $hex 32)", "SETUP_CODE=$(& $hex 4)"))
  }
  Protect-Path $EnvFile

  if (-not $BackupCopy -and -not $Unattended -and -not (Select-String -Path $EnvFile -Pattern '^BACKUP_COPY_DIR=.' -Quiet)) {
    Write-Host "`nIf this computer is stolen or breaks, a second copy saves your records."
    Write-Host 'Type a folder on a USB drive or in a synced cloud folder, for example E:\TippyBackup'
    $BackupCopy = Read-Host 'Folder for the second copy (or press Enter to do this later)'
  }
  if ($BackupCopy) {
    New-Item -ItemType Directory -Force $BackupCopy | Out-Null
    Set-EnvValue 'BACKUP_COPY_DIR' (Resolve-Path $BackupCopy).Path
  }

  $action = New-ScheduledTaskAction -Execute 'cmd.exe' -Argument "/c `"`"$App\windows\run.cmd`" `"$node`" `"$Root\server.log`"`""
  $set = New-ScheduledTaskSettingsSet -AllowStartIfOnBatteries -DontStopIfGoingOnBatteries -ExecutionTimeLimit ([TimeSpan]::Zero) -MultipleInstances IgnoreNew
  $who = New-ScheduledTaskPrincipal -UserId 'S-1-5-18' -LogonType ServiceAccount -RunLevel Highest
  Register-ScheduledTask -TaskName $TaskName -Action $action -Trigger (New-ScheduledTaskTrigger -AtStartup) -Settings $set -Principal $who -Force | Out-Null
  powercfg /change standby-timeout-ac 0
  powercfg /change hibernate-timeout-ac 0
  $status = Start-Tippy
  [IO.File]::WriteAllLines((Join-Path ([Environment]::GetFolderPath('CommonDesktopDirectory')) 'Tippy Print.url'), @('[InternetShortcut]', 'URL=http://localhost:3000/'))

  Write-Host "`nDone. Tippy Print is running and will start with the computer." -ForegroundColor Green
  Write-Host 'Open it with the "Tippy Print" icon on the desktop.'
  if ($status.setup) {
    $code = ((Get-Content $EnvFile) -like 'SETUP_CODE=*')[0].Substring(11)
    Write-Host "`nSetup code, needed once to create the owner account: $code`n" -ForegroundColor Yellow
    if (-not $Unattended) { Start-Process 'http://localhost:3000' }
  }
} catch { Write-Host "`n$($_.Exception.Message)`n" -ForegroundColor Red; exit 1 }
