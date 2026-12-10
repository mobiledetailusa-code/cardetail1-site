# Daily encrypted Blob + Postgres backup for the owner's Windows PC (runbooks.md §6.1, §6.4).
# One-time setup:  powershell -File scripts\blob-backup-daily.ps1 -Setup
#   stores the Netlify PAT, the backup passphrase and (optional) a dedicated Postgres backup URL
#   DPAPI-encrypted (this Windows user only)
#   in %LOCALAPPDATA%\cd1-backup\secrets.xml. Values are never printed.
# Daily run:       powershell -File scripts\blob-backup-daily.ps1 -Dest D:\cd1-backups
#   Blob export -> verify; pg_dump -> verify (if a Postgres URL was saved);
#   delete blobs-*.cd1bak / pg-*.cd1pg older than -RetentionDays. Exit code != 0 on any failure.
param(
  [switch]$Setup,
  [string]$Dest = 'D:\cd1-backups',
  [int]$RetentionDays = 30
)
$ErrorActionPreference = 'Stop'
$secretDir = Join-Path $env:LOCALAPPDATA 'cd1-backup'
$secretFile = Join-Path $secretDir 'secrets.xml'
$repo = Split-Path -Parent $PSScriptRoot
$site = 'd7e5f77c-1f0b-4209-a9df-3d6aae380dd0'

if ($Setup) {
  New-Item -ItemType Directory -Force $secretDir | Out-Null
  [pscustomobject]@{
    Token      = Read-Host -AsSecureString 'Netlify PAT'
    Passphrase = Read-Host -AsSecureString 'Backup passphrase (>= 20 chars, also in password manager)'
    PgUrl      = Read-Host -AsSecureString 'Postgres backup URL (dedicated read credential; Enter to skip)'
  } | Export-Clixml $secretFile
  Write-Output "saved (DPAPI, current user): $secretFile"
  exit 0
}

function Get-Plain([securestring]$s) {
  [Runtime.InteropServices.Marshal]::PtrToStringAuto([Runtime.InteropServices.Marshal]::SecureStringToBSTR($s))
}

$sec = Import-Clixml $secretFile
New-Item -ItemType Directory -Force $Dest | Out-Null
$stamp = '{0:yyyy-MM-dd-HHmm}' -f (Get-Date)
$out = Join-Path $Dest "blobs-$stamp.cd1bak"
$pgOut = Join-Path $Dest "pg-$stamp.cd1pg"
$pgUrl = if ($sec.PgUrl) { Get-Plain $sec.PgUrl } else { '' }
$env:NETLIFY_AUTH_TOKEN = Get-Plain $sec.Token
$env:CD1_BACKUP_PASSPHRASE = Get-Plain $sec.Passphrase
try {
  Push-Location $repo
  node scripts/blob-backup.js export --site $site --source-production --out $out
  if ($LASTEXITCODE -ne 0) { throw "export failed ($LASTEXITCODE)" }
  node scripts/blob-backup.js verify --in $out
  if ($LASTEXITCODE -ne 0) { throw "verify failed ($LASTEXITCODE)" }
  if ($pgUrl) {
    $env:CD1_PG_BACKUP_URL = $pgUrl
    node scripts/pg-backup.js dump --out $pgOut
    if ($LASTEXITCODE -ne 0) { throw "pg dump failed ($LASTEXITCODE)" }
    node scripts/pg-backup.js verify --in $pgOut
    if ($LASTEXITCODE -ne 0) { throw "pg verify failed ($LASTEXITCODE)" }
  }
} finally {
  Pop-Location
  Remove-Item Env:NETLIFY_AUTH_TOKEN, Env:CD1_BACKUP_PASSPHRASE, Env:CD1_PG_BACKUP_URL -ErrorAction SilentlyContinue
}
Get-ChildItem $Dest -File | Where-Object { $_.Name -like 'blobs-*.cd1bak' -or $_.Name -like 'pg-*.cd1pg' } |
  Where-Object { $_.LastWriteTime -lt (Get-Date).AddDays(-$RetentionDays) } |
  Remove-Item -Confirm:$false
Write-Output "ok: $out$(if ($pgUrl) { " + $pgOut" })"
