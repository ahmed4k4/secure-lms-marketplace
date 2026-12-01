# One command for local development on Windows:  powershell -ExecutionPolicy Bypass -File scripts\dev-up.ps1
# 1) makes sure the video transcoder container is running (needs Docker Desktop)  2) starts the website.
$ErrorActionPreference = 'Stop'
$dockerOk = $false
if (Get-Command docker -ErrorAction SilentlyContinue) { docker info *> $null; if ($LASTEXITCODE -eq 0) { $dockerOk = $true } }
if (-not $dockerOk) {
  Write-Host 'Docker Desktop is not running: the website works and already-converted videos play, but NEW uploads will not be converted until you start Docker Desktop.' -ForegroundColor Yellow
} else {
  $state = docker ps -a --filter "name=archai-lms-transcoder" --format "{{.Status}}"
  if (-not $state) { Write-Host 'Transcoder not built yet: building (once)...' -ForegroundColor Cyan; & "$PSScriptRoot\transcoder-up.ps1"; exit }
  elseif ($state -notmatch '^Up') { Write-Host 'Starting the transcoder container...' -ForegroundColor Cyan; docker start archai-lms-transcoder | Out-Null }
  else { Write-Host 'Transcoder container is running.' -ForegroundColor Green }
}
Write-Host 'Starting the website on http://localhost:3000 ...' -ForegroundColor Cyan
npm run dev
