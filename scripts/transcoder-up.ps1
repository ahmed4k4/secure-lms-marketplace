# Starts the video transcoder on Windows (Docker Desktop required).
# Run from the project root:  powershell -ExecutionPolicy Bypass -File scripts\transcoder-up.ps1
$ErrorActionPreference = 'Stop'
if (-not (Get-Command docker -ErrorAction SilentlyContinue)) { Write-Host 'Docker is not installed. Install Docker Desktop from https://www.docker.com/products/docker-desktop , start it, then run this script again.' -ForegroundColor Red; exit 1 }
docker info *> $null
if ($LASTEXITCODE -ne 0) { Write-Host 'Docker Desktop is installed but not running. Start it and wait until it says "Engine running".' -ForegroundColor Red; exit 1 }
$src = if (Test-Path '.env.local') { '.env.local' } elseif (Test-Path '.env') { '.env' } else { Write-Host 'No .env.local found in this folder.' -ForegroundColor Red; exit 1 }
$keys = 'NEXT_PUBLIC_SUPABASE_URL','SUPABASE_SERVICE_ROLE_KEY','R2_ACCOUNT_ID','R2_ACCESS_KEY_ID','R2_SECRET_ACCESS_KEY','R2_BUCKET','AXINOM_COMMUNICATION_KEY_ID','AXINOM_COMMUNICATION_KEY_BASE64'
$vals = @{}
foreach ($line in Get-Content $src -Encoding UTF8) {
  if ($line -match '^\s*([A-Za-z_][A-Za-z0-9_]*)\s*=\s*(.*)$') {
    $v = $Matches[2].Trim()
    if ($v -match '^["'']') { $q = $v[0]; $e = $v.IndexOf($q, 1); if ($e -gt 0) { $v = $v.Substring(1, $e - 1) } else { $v = $v.Substring(1) } }
    else { $v = ($v -replace '\s+#.*$', '').Trim() }   # Docker env-files do NOT understand inline comments, dotenv does
    $vals[$Matches[1]] = $v
  }
}
$missing = $keys | Where-Object { -not $vals[$_] -or $vals[$_] -match 'xxxxxxxx|BASE64_COMMUNICATION_KEY' }
if ($missing) { Write-Host ('Missing or placeholder values in ' + $src + ': ' + ($missing -join ', ')) -ForegroundColor Red; exit 1 }
$lines = $keys | ForEach-Object { "$_=$($vals[$_])" }
$lines += 'TRANSCODER_MAX_JOBS=1'; $lines += 'TRANSCODER_MEMORY=4g'; $lines += 'TRANSCODER_CPUS=2'
$target = Join-Path (Get-Location) 'workers\transcoder\.env.transcoder'
[System.IO.File]::WriteAllLines($target, $lines, (New-Object System.Text.UTF8Encoding($false)))   # UTF-8 without BOM
Write-Host 'Building and starting the transcoder (first build downloads ffmpeg and Shaka Packager, a few minutes)...' -ForegroundColor Cyan
docker compose -f workers/transcoder/docker-compose.yml --env-file workers/transcoder/.env.transcoder up -d --build
if ($LASTEXITCODE -ne 0) { Write-Host 'docker compose failed. Read the error above.' -ForegroundColor Red; exit 1 }
Start-Sleep -Seconds 6
Write-Host '--- transcoder log (Ctrl+C to leave; it keeps running) ---' -ForegroundColor Cyan
docker logs --tail 30 -f archai-lms-transcoder
