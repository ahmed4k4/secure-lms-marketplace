# Running locally on Windows

Docker is needed ONLY for converting newly uploaded videos (the transcoder). The website itself does not need Docker, and videos that are already converted play without it.

Every day:
1. Start Docker Desktop (wait for "Engine running").
2. `powershell -ExecutionPolicy Bypass -File scripts\dev-up.ps1` (starts the transcoder container, then the website). Or manually: `docker start archai-lms-transcoder` and `npm run dev`.
3. Open http://localhost:3000 in Chrome or Edge.

First time only: `scripts\transcoder-up.ps1` (builds the container), then `npm run video:doctor`.
After uploading a video: wait until the lesson page shows "Ready to play" (use `docker logs -f archai-lms-transcoder` to watch), then open the lesson as a student.
Problems: `npm run video:doctor` (conversion) and `npm run drm:probe` (playback/license).
