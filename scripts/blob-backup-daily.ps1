# Daily encrypted Blob + Postgres backup for the owner's Windows PC (runbooks.md §6.1, §6.1a, §6.4).
# One-time setup:  powershell -File scripts\blob-backup-daily.ps1 -Setup
#   stores the Netlify PAT, the backup passphrase and (optional) a dedicated Postgres backup URL
#   DPAPI-encrypted for this Windows user in %LOCALAPPDATA%\cd1-backup\secrets.xml. Values are never printed.
# Daily run:  powershell -File scripts\blob-backup-daily.ps1 -Dest <BitLocker folder> -CopyTo <second folder>
#   Blob export -> verify; pg_dump -> verify (if a Postgres URL was saved); copy the encrypted files to
#   -CopyTo; delete files older than -RetentionDays in both places; append one line to backup.log.
# Missed-backup check:  powershell -File scripts\blob-backup-daily.ps1 -Check -Dest <folder>
#   pops up a Windows alert and exits 1 when the newest verified Blob backup is older than -MaxAgeHours.
param(
  [switch]$Setup,
  [switch]$Check,
  [string]$Dest = (Join-Path $env:USERPROFILE 'cd1-backups'),
  [string]$CopyTo = '',
  [int]$RetentionDays = 30,
  [int]$MaxAgeHours = 26
)
$ErrorActionPreference = 'Stop'
$secretDir = Join-Path $env:LOCALAPPDATA 'cd1-backup'
$secretFile = Join-Path $secretDir 'secrets.xml'
$repo = Split-Path -Parent $PSScriptRoot
$site = 'd7e5f77c-1f0b-4209-a9df-3d6aae380dd0'
$log = Join-Path $Dest 'backup.log'

function Send-Alert([string]$text) {
  try { (New-Object -ComObject WScript.Shell).Popup($text, 0, 'Cardetail1 backup', 48) | Out-Null } catch { }
}

if ($Setup) {
  New-Item -ItemType Directory -Force $secretDir | Out-Null
  [pscustomobject]@{
    Token      = Read-Host -AsSecureString 'Netlify PAT'
    Passphrase = Read-Host -AsSecureString 'Backup passphrase (>= 20 chars, also in password manager)'
    PgUrl      = Read-Host -AsSecureString 'Postgres backup URL (dedicated credential; Enter to skip)'
  } | Export-Clixml $secretFile
  Write-Output "saved (DPAPI, current user): $secretFile"
  exit 0
}

if ($Check) {
  $newest = Get-ChildItem $Dest -Filter 'blobs-*.cd1bak' -ErrorAction SilentlyContinue | Sort-Object LastWriteTime -Descending | Select-Object -First 1
  $ok = $newest -and $newest.LastWriteTime -gt (Get-Date).AddHours(-$MaxAgeHours) -and
        (Select-String -Path $log -Pattern ([regex]::Escape($newest.Name) + '.*OK') -Quiet -ErrorAction SilentlyContinue)
  if (-not $ok) { Send-Alert "No verified Cardetail1 backup in the last $MaxAgeHours h. See $log and runbooks.md §6.1a."; exit 1 }
  Write-Output "backup fresh: $($newest.Name)"; exit 0
}

function Get-Plain([securestring]$s) {
  [Runtime.InteropServices.Marshal]::PtrToStringAuto([Runtime.InteropServices.Marshal]::SecureStringToBSTR($s))
}

New-Item -ItemType Directory -Force $Dest | Out-Null
$stamp = '{0:yyyy-MM-dd-HHmm}' -f (Get-Date)
$out = Join-Path $Dest "blobs-$stamp.cd1bak"
$pgOut = Join-Path $Dest "pg-$stamp.cd1pg"
$sec = Import-Clixml $secretFile
$pgUrl = if ($sec.PgUrl) { Get-Plain $sec.PgUrl } else { '' }
$files = @()
try {
  $env:NETLIFY_AUTH_TOKEN = Get-Plain $sec.Token
  $env:CD1_BACKUP_PASSPHRASE = Get-Plain $sec.Passphrase
  Push-Location $repo
  node scripts/blob-backup.js export --site $site --source-production --out $out
  if ($LASTEXITCODE -ne 0) { throw "blob export failed ($LASTEXITCODE)" }
  node scripts/blob-backup.js verify --in $out
  if ($LASTEXITCODE -ne 0) { throw "blob verify failed ($LASTEXITCODE)" }
  $files += $out
  if ($pgUrl) {
    $env:CD1_PG_BACKUP_URL = $pgUrl
    node scripts/pg-backup.js dump --out $pgOut
    if ($LASTEXITCODE -ne 0) { throw "pg dump failed ($LASTEXITCODE)" }
    node scripts/pg-backup.js verify --in $pgOut
    if ($LASTEXITCODE -ne 0) { throw "pg verify failed ($LASTEXITCODE)" }
    $files += $pgOut
  }
} catch {
  Add-Content $log "$(Get-Date -Format s) FAIL $($_.Exception.Message)"
  Send-Alert "Cardetail1 backup FAILED: $($_.Exception.Message)"
  exit 1
} finally {
  Pop-Location -ErrorAction SilentlyContinue
  Remove-Item Env:NETLIFY_AUTH_TOKEN, Env:CD1_BACKUP_PASSPHRASE, Env:CD1_PG_BACKUP_URL -ErrorAction SilentlyContinue
}
if ($CopyTo) {
  New-Item -ItemType Directory -Force $CopyTo | Out-Null
  $files | ForEach-Object { Copy-Item $_ $CopyTo }
}
foreach ($dir in @($Dest, $CopyTo) | Where-Object { $_ }) {
  Get-ChildItem $dir -File | Where-Object { $_.Name -like 'blobs-*.cd1bak' -or $_.Name -like 'pg-*.cd1pg' } |
    Where-Object { $_.LastWriteTime -lt (Get-Date).AddDays(-$RetentionDays) } |
    Remove-Item -Confirm:$false
}
$names = ($files | ForEach-Object { Split-Path $_ -Leaf }) -join ' + '
Add-Content $log "$(Get-Date -Format s) $names OK"
Write-Output "ok: $names"
