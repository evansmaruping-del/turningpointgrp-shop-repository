. (Join-Path $PSScriptRoot 'common.ps1')
try {
  if (-not (Test-Path $EnvFile)) { throw 'Install Tippy Print on this computer first.' }
  $ts = Join-Path $env:ProgramFiles 'Tailscale\tailscale.exe'
  if (-not (Test-Path $ts) -and (Get-Command winget.exe -ErrorAction SilentlyContinue)) {
    Write-Host 'Installing Tailscale, which provides the secure address...'
    winget install --id Tailscale.Tailscale --exact --accept-source-agreements --accept-package-agreements
  }
  if (-not (Test-Path $ts)) { throw 'Install Tailscale from https://tailscale.com/download, then run this again.' }
  $s = & $ts status --json | Out-String | ConvertFrom-Json
  if ($s.BackendState -ne 'Running') { throw "Open Tailscale from the Start menu and sign in with the owner's account, then run this again." }

  Write-Host "`nIf a web link appears below, open it, allow Funnel, and come back here.`n"
  & $ts funnel --bg 3000
  if ($LASTEXITCODE) { throw 'Tailscale could not create the address. Read the message above, then run this again.' }
  $url = 'https://' + $s.Self.DNSName.TrimEnd('.')
  Set-EnvValue 'PUBLIC_URL' $url
  Set-EnvValue 'TRUST_PROXY' '1'
  Protect-Path $EnvFile
  Stop-Tippy; Start-Tippy | Out-Null
  Write-Host "`nDone. On phones, and away from the shop, open:`n`n   $url`n" -ForegroundColor Green
  Write-Host 'A new address can take a few minutes to work. On this computer, keep using the desktop icon.'
  Write-Host 'In the Tailscale admin page, choose "Disable key expiry" for this computer, or the address stops working after some months.'
} catch { Write-Host "`n$($_.Exception.Message)`n" -ForegroundColor Red; exit 1 }
