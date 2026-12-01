# Troubleshooting: "video is being converted" and e-mail confirmation links

## 1. "تم رفع الفيديو ويجري تحويله… حاول مرة أخرى" (VIDEO_PROCESSING)
This message is correct behaviour while `lesson_videos.processing_status <> 'ready'`. A video stays `queued` forever when nothing consumes the queue.
The upload only stores the source file in private R2 and inserts a row in `video_transcode_jobs`. **A separate long-running worker must pick it up.**

Checklist (all are required; Vercel alone cannot do this):
1. `workers/transcoder` is running (Docker, on a VPS/VM, not on Vercel). `docker logs archai-lms-transcoder` must show `[worker]` lines and no `queue claim failed`.
2. Real Axinom credentials in BOTH the web app and the worker: `AXINOM_COMMUNICATION_KEY_ID` (a UUID) and `AXINOM_COMMUNICATION_KEY_BASE64` (decodes to 32 bytes). The `xxxxxxxx-…` / `BASE64_COMMUNICATION_KEY_FROM_AXINOM` placeholders make processing and playback fail closed.
3. `AXINOM_FAIRPLAY_CERTIFICATE_URL` pointing to a real HTTPS `.cer`.
4. Cloudflare `workers/media-edge` deployed and `MEDIA_EDGE_BASE_URL=https://media.<your-domain>` set on the web host (mandatory in production).
5. The lesson page now shows the real state (Queued / Converting / Failed + error) and a **Retry processing** button. "Waiting ≥ 10 min" almost always means item 1.

Check directly in Supabase SQL editor:
```sql
select lesson_id, status, attempts, last_error, created_at, heartbeat_at from video_transcode_jobs order by created_at desc limit 10;
```
`queued` with old `created_at` and `attempts = 0` => worker not running. `failed` => read `last_error`.

## 2. E-mail confirmation should sign the user in
1. Set `NEXT_PUBLIC_SITE_URL` to the exact production origin (the variable name `NEXT_PUBLIC_APP_URL` is now accepted as an alias, but prefer SITE_URL). Redeploy: NEXT_PUBLIC_* values are inlined at build time.
2. Supabase > Authentication > URL Configuration: **Site URL** = your origin; **Redirect URLs** must include `https://<origin>/auth/callback` (and `http://localhost:3000/auth/callback` for dev).
3. Paste `supabase/email-templates/confirm-signup.html` (and `reset-password.html`) into the matching templates. They link to `/auth/callback?token_hash=…`, which verifies the token and creates the session in any browser, then redirects to `/dashboard`.
4. Authentication > Providers > Email: keep "Confirm email" enabled; add Google (client id/secret + the same redirect URL) for one-click sign-in.
5. Configure custom SMTP (Resend/Brevo/SES). Supabase's built-in mailer is rate-limited and not for production.

## 3. Secrets hygiene
Never paste `.env.local` into chats or commit it. If it was shared, rotate: Supabase service-role key (and JWT secret if possible), R2 access key pair, `PLAYBACK_HMAC_SECRET` (also on the media-edge worker), `CRON_SECRET`.

## 4. Starting the transcoder (the actual fix for "converting forever")
Needs any Linux server (or a PC) with Docker, >= 4 GB RAM, and free disk of about 3x your largest video.
```sh
git clone/copy the project, then from the project root:
cp workers/transcoder/.env.transcoder.example workers/transcoder/.env.transcoder   # fill in the 8 values
docker compose -f workers/transcoder/docker-compose.yml --env-file workers/transcoder/.env.transcoder up -d --build
docker logs -f archai-lms-transcoder
```
Healthy log: the worker starts without an error and, when a job exists, prints progress lines. Then press **Retry processing** on the lesson page.
Common startup errors: `AXINOM_COMMUNICATION_KEY_ID must be a UUID` / `..._BASE64 must decode to 32 bytes` (wrong values), `queue claim failed` (Supabase migrations through 0023 not applied, or wrong service-role key), R2 `AccessDenied` (key lacks read/write on the private bucket).

Safari / iPhone: all iOS browsers use FairPlay. Without a registered FairPlay certificate (`AXINOM_FAIRPLAY_CERTIFICATE_URL` still a placeholder) videos will play on Chrome/Android/Windows but NOT on iPhone/Safari.

### Windows quick path
```powershell
npm run video:doctor                                   # tells you exactly what is wrong
powershell -ExecutionPolicy Bypass -File scripts\transcoder-up.ps1   # needs Docker Desktop running
npm run video:doctor                                   # should now show the container running
```
Then open the lesson in the instructor area and press **Retry processing**. Keep the container running; every new upload is processed by it.
