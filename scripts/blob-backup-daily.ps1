# Daily encrypted Blob backup for the owner's Windows PC (runbooks.md §6.1–6.2).
# One-time setup:  powershell -File scripts\blob-backup-daily.ps1 -Setup
#   stores the Netlify PAT and the backup passphrase DPAPI-encrypted (this Windows user only)
#   in %LOCALAPPDATA%\cd1-backup\secrets.xml. Values are never printed.
# Daily run:       powershell -File scripts\blob-backup-daily.ps1 -Dest D:\cd1-backups
#   export (critical,links + unclassified) -> verify -> delete *.cd1bak older than -RetentionDays.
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
  } | Export-Clixml $secretFile
  Write-Output "saved (DPAPI, current user): $secretFile"
  exit 0
}

function Get-Plain([securestring]$s) {
  [Runtime.InteropServices.Marshal]::PtrToStringAuto([Runtime.InteropServices.Marshal]::SecureStringToBSTR($s))
}

$sec = Import-Clixml $secretFile
New-Item -ItemType Directory -Force $Dest | Out-Null
$out = Join-Path $Dest ("blobs-{0:yyyy-MM-dd-HHmm}.cd1bak" -f (Get-Date))
$env:NETLIFY_AUTH_TOKEN = Get-Plain $sec.Token
$env:CD1_BACKUP_PASSPHRASE = Get-Plain $sec.Passphrase
try {
  Push-Location $repo
  node scripts/blob-backup.js export --site $site --source-production --out $out
  if ($LASTEXITCODE -ne 0) { throw "export failed ($LASTEXITCODE)" }
  node scripts/blob-backup.js verify --in $out
  if ($LASTEXITCODE -ne 0) { throw "verify failed ($LASTEXITCODE)" }
} finally {
  Pop-Location
  Remove-Item Env:NETLIFY_AUTH_TOKEN, Env:CD1_BACKUP_PASSPHRASE -ErrorAction SilentlyContinue
}
Get-ChildItem $Dest -Filter 'blobs-*.cd1bak' |
  Where-Object { $_.LastWriteTime -lt (Get-Date).AddDays(-$RetentionDays) } |
  Remove-Item -Confirm:$false
Write-Output "ok: $out"
