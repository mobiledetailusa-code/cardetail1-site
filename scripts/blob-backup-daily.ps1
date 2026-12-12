# Daily encrypted Blob + Postgres backup for the owner's Windows PC (runbooks.md §6.1, §6.1a, §6.4).
#
# Secrets (DPAPI-encrypted for this Windows user in %LOCALAPPDATA%\cd1-backup\secrets.xml; never printed):
#   -Setup      prompts for all three: Netlify PAT, backup passphrase, Postgres direct URL.
#   -SetPgUrl   prompts only for the Postgres direct URL and keeps the other two unchanged.
#   -TestPg     checks the saved URL: server/client versions, production schema and the pinned identity.
#   -PinPg      prints the fingerprint (system id, last migration, BookingRecord count/latest) and pins the
#               system id in %LOCALAPPDATA%\cd1-backup\pg-identity.txt (not secret). Confirm first that the
#               BookingRecord count matches Prisma Studio for cardetail1/Primary. Daily PG backups refuse to
#               run unpinned or against another system id, so a schema-identical staging clone never qualifies.
#
# Daily run:  -Dest <BitLocker folder> -CopyTo <second folder> [-Component All|Blob|Pg] [-Force]
#   Each component (BLOB, PG) runs, verifies, copies and logs on its own, with bounded retries for
#   transient failures (3 attempts, 1 and 5 min apart). A component that already has a verified backup
#   today is skipped (no repeated exports) unless -Force. One SUMMARY line per run: COMPLETE only when
#   both BLOB and PG are verified today; otherwise PARTIAL plus a Windows alert and exit 1.
#   backup.log lines:  <ts> BLOB OK <file> | BLOB FAIL <msg> | PG OK <file> | PG FAIL <msg> | PG MISSING <why>
#                      <ts> SUMMARY COMPLETE | SUMMARY PARTIAL blob=<state> pg=<state>
# Missed-backup check:  -Check -Dest <folder>
#   alerts (and exits 1) unless BOTH a verified Blob and a verified Postgres backup are newer than -MaxAgeHours.
param(
  [switch]$Setup,
  [switch]$SetPgUrl,
  [switch]$TestPg,
  [switch]$PinPg,
  [switch]$Check,
  [switch]$Force,
  [ValidateSet('All', 'Blob', 'Pg')][string]$Component = 'All',
  [string]$Dest = (Join-Path $env:USERPROFILE 'cd1-backups'),
  [string]$CopyTo = '',
  [int]$RetentionDays = 30,
  [int]$MaxAgeHours = 26,
  [int]$Attempts = 3
)
$ErrorActionPreference = 'Stop'
$secretDir = Join-Path $env:LOCALAPPDATA 'cd1-backup'
$secretFile = Join-Path $secretDir 'secrets.xml'
$repo = Split-Path -Parent $PSScriptRoot
$site = 'd7e5f77c-1f0b-4209-a9df-3d6aae380dd0'
$log = Join-Path $Dest 'backup.log'
$pinFile = Join-Path $secretDir 'pg-identity.txt'
function Set-PinEnv { if (Test-Path $pinFile) { $env:CD1_PG_EXPECT_SYSID = (Get-Content $pinFile -Raw).Trim() } }

function Send-Alert([string]$text) {
  try { (New-Object -ComObject WScript.Shell).Popup($text, 0, 'Cardetail1 backup', 48) | Out-Null } catch { }
}
function Get-Plain([securestring]$s) {
  if (-not $s) { return '' }
  [Runtime.InteropServices.Marshal]::PtrToStringAuto([Runtime.InteropServices.Marshal]::SecureStringToBSTR($s))
}
function Write-Log([string]$line) { New-Item -ItemType Directory -Force $Dest | Out-Null; Add-Content $log "$(Get-Date -Format s) $line" }
function Clean([string]$s) { ($s -replace 'postgres(ql)?://\S+', '<url>' -replace 'nfp_\w+', '<token>').Trim() }

if ($Setup) {
  New-Item -ItemType Directory -Force $secretDir | Out-Null
  [pscustomobject]@{
    Token      = Read-Host -AsSecureString 'Netlify PAT'
    Passphrase = Read-Host -AsSecureString 'Backup passphrase (>= 20 chars, also in password manager)'
    PgUrl      = Read-Host -AsSecureString 'Postgres DIRECT URL of the Cardetail1 production database (Enter to skip)'
  } | Export-Clixml $secretFile
  Write-Output "saved (DPAPI, current user): $secretFile"
  exit 0
}

if ($SetPgUrl) {
  if (-not (Test-Path $secretFile)) { Write-Output 'run -Setup first'; exit 2 }
  $sec = Import-Clixml $secretFile
  $new = Read-Host -AsSecureString 'Postgres DIRECT URL of the Cardetail1 production database'
  [pscustomobject]@{ Token = $sec.Token; Passphrase = $sec.Passphrase; PgUrl = $new } | Export-Clixml $secretFile
  Write-Output 'Postgres URL updated (Netlify PAT and passphrase unchanged). Next: -TestPg'
  exit 0
}

function Get-LastOk([string]$component) {
  # Newest verified backup time for BLOB or PG. Pre-2026-12-11 lines ("<ts> blobs-...cd1bak OK") count
  # for BLOB only: Postgres dumps from before the identity guard are not trusted.
  if (-not (Test-Path $log)) { return $null }
  $pattern = if ($component -eq 'BLOB') { '^(\S+) (BLOB OK |blobs-\S+\.cd1bak( \+ \S+)? OK$)' } else { '^(\S+) PG OK ' }
  $hits = @(Select-String -Path $log -Pattern $pattern)
  if (-not $hits.Count) { return $null }
  [datetime]::Parse($hits[-1].Matches[0].Groups[1].Value)
}

if ($Check) {
  $limit = (Get-Date).AddHours(-$MaxAgeHours)
  $problems = @()
  foreach ($c in 'BLOB', 'PG') {
    $t = Get-LastOk $c
    if (-not $t -or $t -lt $limit) { $problems += "$c (last verified: $(if ($t) { $t.ToString('s') } else { 'never' }))" }
  }
  if ($problems) { Send-Alert "No verified Cardetail1 backup in the last $MaxAgeHours h for: $($problems -join ', '). See $log and runbooks.md §6.1a."; Write-Output "STALE: $($problems -join ', ')"; exit 1 }
  Write-Output 'backups fresh: BLOB and PG'; exit 0
}

if (-not (Test-Path $secretFile)) { Send-Alert 'Cardetail1 backup: secrets missing; run -Setup.'; exit 2 }
$sec = Import-Clixml $secretFile

function Invoke-Node([string[]]$argv) {
  # Returns @{ code; out } with stdout+stderr; secrets travel only in environment variables.
  $out = & cmd /c "node $($argv -join ' ') 2>&1"
  $code = $LASTEXITCODE
  $text = ($out | ForEach-Object { "$_" }) -join "`n"
  Write-Host (Clean $text)
  @{ code = $code; out = $text }
}
function Get-LastError($r) {
  $line = ($r.out -split "`n" | Where-Object { $_ -match '(pg-backup|blob-backup):|Error' } | Select-Object -Last 1)
  if (-not $line) { $line = "exit $($r.code)" }
  Clean $line
}

if ($TestPg -or $PinPg) {
  $env:CD1_PG_BACKUP_URL = Get-Plain $sec.PgUrl
  if ($TestPg) { Set-PinEnv }
  Push-Location $repo
  try {
    if (-not $env:CD1_PG_BACKUP_URL) { Write-Output 'no Postgres URL saved; run -SetPgUrl'; exit 2 }
    $v = Invoke-Node @('scripts/pg-backup.js', 'server-version')
    if ($v.code -ne 0) { Write-Output "FAIL: $(Get-LastError $v)"; exit $v.code }
    $i = Invoke-Node @('scripts/pg-backup.js', 'identity')
    if ($i.code -ne 0) { Write-Output "FAIL: $(Get-LastError $i)"; exit $i.code }
    if ($PinPg) {
      $sys = ([regex]::Match($i.out, 'systemId=(\d+)')).Groups[1].Value
      if (-not $sys) { Write-Output 'FAIL: no system id'; exit 2 }
      Set-Content -Path $pinFile -Value $sys
      Write-Output "PinPg: pinned system id $sys (compare the fingerprint above with Prisma Studio for cardetail1/Primary)"; exit 0
    }
    if (-not (Test-Path $pinFile)) { Write-Output 'TestPg: schema OK but identity NOT PINNED; run -PinPg after checking the fingerprint'; exit 3 }
    Write-Output 'TestPg: OK (pinned production database, compatible client)'; exit 0
  } finally { Pop-Location; Remove-Item Env:CD1_PG_BACKUP_URL, Env:CD1_PG_EXPECT_SYSID -ErrorAction SilentlyContinue }
}

# Runs one component with bounded retries. Exit 2 (configuration) and 3 (wrong database) are never retried.
function Invoke-Component([string]$name, [scriptblock]$body) {
  for ($i = 1; $i -le $Attempts; $i++) {
    $res = & $body
    if ($res.ok) { return $res }
    if ($res.code -in 2, 3 -or $i -eq $Attempts) { return $res }
    Write-Host "$name attempt $i failed ($($res.msg)); retrying"
    Start-Sleep -Seconds (@(60, 300)[[Math]::Min($i - 1, 1)])
  }
}

function Copy-Out([string]$file) {
  if ($CopyTo) { New-Item -ItemType Directory -Force $CopyTo | Out-Null; Copy-Item $file $CopyTo -Force }
}

New-Item -ItemType Directory -Force $Dest | Out-Null
$today = (Get-Date).Date
$state = @{ BLOB = 'skipped'; PG = 'skipped' }
Push-Location $repo
try {
  $env:CD1_BACKUP_PASSPHRASE = Get-Plain $sec.Passphrase

  if ($Component -in 'All', 'Blob') {
    $last = Get-LastOk 'BLOB'
    if (-not $Force -and $last -and $last -ge $today) { $state.BLOB = 'OK(today)' }
    else {
      $env:NETLIFY_AUTH_TOKEN = Get-Plain $sec.Token
      $res = Invoke-Component 'BLOB' {
        $out = Join-Path $Dest ('blobs-{0:yyyy-MM-dd-HHmmss}.cd1bak' -f (Get-Date))
        $r = Invoke-Node @('scripts/blob-backup.js', 'export', '--site', $site, '--source-production', '--out', "`"$out`"")
        if ($r.code -ne 0) { Remove-Item $out -ErrorAction SilentlyContinue; return @{ ok = $false; code = $r.code; msg = "export: $(Get-LastError $r)" } }
        $r = Invoke-Node @('scripts/blob-backup.js', 'verify', '--in', "`"$out`"")
        if ($r.code -ne 0) { return @{ ok = $false; code = $r.code; msg = "verify: $(Get-LastError $r)" } }
        @{ ok = $true; file = $out }
      }
      Remove-Item Env:NETLIFY_AUTH_TOKEN -ErrorAction SilentlyContinue
      if ($res.ok) { Copy-Out $res.file; Write-Log "BLOB OK $(Split-Path $res.file -Leaf)"; $state.BLOB = 'OK' }
      else { Write-Log "BLOB FAIL $($res.msg)"; $state.BLOB = 'FAIL' }
    }
  }

  if ($Component -in 'All', 'Pg') {
    $pgUrl = Get-Plain $sec.PgUrl
    $last = Get-LastOk 'PG'
    if (-not $pgUrl) { Write-Log 'PG MISSING no Postgres URL saved (run -SetPgUrl)'; $state.PG = 'MISSING' }
    elseif (-not $Force -and $last -and $last -ge $today) { $state.PG = 'OK(today)' }
    else {
      $env:CD1_PG_BACKUP_URL = $pgUrl
      $env:CD1_PG_REQUIRE_PIN = '1'; Set-PinEnv
      $res = Invoke-Component 'PG' {
        $out = Join-Path $Dest ('pg-{0:yyyy-MM-dd-HHmmss}.cd1pg' -f (Get-Date))
        $r = Invoke-Node @('scripts/pg-backup.js', 'dump', '--out', "`"$out`"")
        if ($r.code -ne 0) { Remove-Item $out -ErrorAction SilentlyContinue; return @{ ok = $false; code = $r.code; msg = "dump: $(Get-LastError $r)" } }
        $r = Invoke-Node @('scripts/pg-backup.js', 'verify', '--in', "`"$out`"")
        if ($r.code -ne 0) { return @{ ok = $false; code = $r.code; msg = "verify: $(Get-LastError $r)" } }
        @{ ok = $true; file = $out }
      }
      Remove-Item Env:CD1_PG_BACKUP_URL, Env:CD1_PG_REQUIRE_PIN, Env:CD1_PG_EXPECT_SYSID -ErrorAction SilentlyContinue
      if ($res.ok) { Copy-Out $res.file; Write-Log "PG OK $(Split-Path $res.file -Leaf)"; $state.PG = 'OK' }
      else { Write-Log "PG FAIL $($res.msg)"; $state.PG = 'FAIL' }
    }
  }
} finally {
  Pop-Location -ErrorAction SilentlyContinue
  Remove-Item Env:NETLIFY_AUTH_TOKEN, Env:CD1_BACKUP_PASSPHRASE, Env:CD1_PG_BACKUP_URL -ErrorAction SilentlyContinue
}

foreach ($dir in @($Dest, $CopyTo) | Where-Object { $_ }) {
  Get-ChildItem $dir -File -ErrorAction SilentlyContinue | Where-Object { $_.Name -like 'blobs-*.cd1bak' -or $_.Name -like 'pg-*.cd1pg' } |
    Where-Object { $_.LastWriteTime -lt (Get-Date).AddDays(-$RetentionDays) } |
    Remove-Item -Confirm:$false
}

$blobOk = (Get-LastOk 'BLOB') -ge $today
$pgOk = (Get-LastOk 'PG') -ge $today
if ($blobOk -and $pgOk) { Write-Log 'SUMMARY COMPLETE'; Write-Output 'COMPLETE: BLOB and PG verified today'; exit 0 }
Write-Log "SUMMARY PARTIAL blob=$($state.BLOB) pg=$($state.PG)"
Send-Alert "Cardetail1 backup INCOMPLETE: Blob=$($state.BLOB), Postgres=$($state.PG). Production Postgres has no independent backup until PG is OK. See $log."
Write-Output "PARTIAL: blob=$($state.BLOB) pg=$($state.PG)"
exit 1
