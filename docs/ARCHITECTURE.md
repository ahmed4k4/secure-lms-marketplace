# Archai Academy architecture — 2.1.0

## Runtime topology

```text
Browser
  ├─ Next.js (Vercel / Node): server components, server actions, auth and JSON APIs
  │    └─ Supabase: Auth + PostgreSQL + RLS + SECURITY DEFINER RPCs
  ├─ Direct signed PUT / multipart upload ───────────────► private Cloudflare R2
  ├─ Same-origin manifests + license entitlement request ► Next.js / Axinom
  └─ HMAC bearer token + encrypted CMAF segments ────────► Cloudflare media-edge Worker ─► private R2

Private R2 source objects ─► isolated FFmpeg / Shaka Packager worker
                         └─► encrypted CMAF/HLS + DASH generations ─► private R2
```

The application tier is stateless. Large video bytes never pass through Next.js: the browser uploads directly to R2 using short-lived signed requests, and playback segment bytes are delivered by the Cloudflare Worker after token verification. Manifests and DRM license entitlements remain on the protected application/provider path.

## Trust boundaries and Supabase clients

- `src/lib/supabase/server.ts` operates as the signed-in user; normal reads/writes are subject to RLS.
- `src/lib/supabase/admin.ts` uses the service-role key, imports `server-only`, bypasses RLS and must never be imported into client components. Its use is confined to trusted server modules after the user identity and permission are checked.
- Critical transitions are enforced in SQL (RLS, triggers and SECURITY DEFINER functions), not just hidden in the UI. Service-role-only RPCs are granted explicitly and are not executable by `anon` or `authenticated`.
- Platform accounts have one platform role. Admin permissions are checked server-side. MFA is not included in this application version; protect administrators with strong unique credentials, managed access, session revocation and operational monitoring.

## Data model overview

Migrations `0001`–`0016` provide profiles, roles, permissions, courses, sections, lessons, catalogue, enrollments, entitlements, assessment, submissions, Q&A, notes, certificates, notifications, audit, platform settings and performance indexes. `0017`–`0020` add wallet/revenue, subscriptions, payout/refund and video control workflows. `0021` adds protected-media metadata and invalidates old clear-HLS outputs. `0022` makes playback-session reservations and instructor review transitions atomic. `0023` adds capacity defaults and concurrent upload quota reservations.

Core tables include:

- Identity: `profiles`, `roles`, `permissions`, `role_permissions`, `user_roles`, `instructor_profiles`.
- Course authoring: `categories`, `category_requests`, `courses`, `course_instructors`, `sections`, `lessons`, `lesson_contents`, `lesson_videos`, `lesson_resources`.
- Learning: `lesson_progress`, `quizzes`, `questions`, `question_keys`, `quiz_attempts`, `assignments`, `submissions`, `reviews`, `certificates`, `discussions`, `discussion_replies`, `lesson_notes`, `announcements`, `notifications`.
- Commerce: `products`, `pricing_plans`, `plan_items`, `orders`, `order_items`, `subscriptions`, `entitlements`, `enrollments`, `wallets`, `wallet_transactions`, `instructor_earnings`, `payout_requests`, `refunds`, `payment_events`.
- Platform/security: `playback_sessions`, `video_upload_sessions`, `video_upload_reservations`, `video_transcode_jobs`, `rate_limits`, `audit_logs`, `platform_settings`.

## Authorization model

`can_access_lesson` and related SQL functions evaluate active profile and active entitlement, course publication state, lesson availability and preview rules. API routes also require a verified Supabase user and use ownership/permission RPCs. Instructor course submissions and withdrawals use dedicated RPCs that lock and verify course ownership and allowed state transitions. Administrators review and publish through a separate permission-gated flow.

Sensitive fields such as R2 object keys, DRM metadata, answer keys, role assignments, financial ledger entries and playback reservations are not client-writable. User-facing finance records are immutable ledger events; privileged corrections use audited database functions.

## Upload and quota flow

1. The authenticated user requests an upload. The server validates active account, course-management permission, lesson type, allow-listed MIME, declared byte count and configured maximum.
2. For video, PostgreSQL `reserve_instructor_video_upload` takes a per-user advisory transaction lock, expires stale reservations, counts persisted storage plus other active reservations, and reserves quota before any R2 multipart upload is created.
3. Files larger than 100 MiB use 64 MiB R2 multipart parts. Smaller files use a signed PUT. Both paths upload directly to the private R2 bucket.
4. Confirmation checks `HeadObject` byte count/type and a magic-byte sample. A video is queued for conversion only after successful verification. Reservations are committed on queue success or cancelled on failed/aborted upload; reservations time out after two hours and daily maintenance removes expired/old terminal rows.
5. Source objects stay private and are never returned to students.

Current application caps: max video upload 5,000 MB per file, default instructor quota 50,000 MB, duration default configured by the Super Admin, and maximum output quality constrained by platform settings. These are product limits, not benchmarked host capacity. `workers/transcoder` validates the actual file using `ffprobe`, checks scratch-disk space and limits job concurrency. Size temporary disks and workers from real sample content and observed peak resource use.

## Transcoding and Multi-DRM

The isolated transcoder downloads a source from private R2, validates it, makes adaptive renditions with FFmpeg, encrypts CMAF using Shaka Packager Common Encryption, packages HLS/DASH protection signaling for Widevine/PlayReady/FairPlay, uploads only encrypted output generations, validates manifests and saves only Communication-Key-wrapped content-key material. The raw content key is transient in the worker and process memory; host administrators with elevated process access remain a trust risk.

A real Axinom environment, Communication Key and registered FairPlay certificate are external prerequisites. The player uses the locally bundled Shaka Player package; it requests a short-lived signed license entitlement message only after server-side access validation. A lesson without complete `drm_protected` metadata, wrapped keys and manifests cannot play.

## Protected media delivery

1. The player asks the application for playback. `can_access_lesson` is checked, lesson availability and DRM state are verified, sharing signals are assessed, and `reserve_playback_session` serializes the per-user concurrent-stream limit under an advisory transaction lock.
2. The app returns same-origin master HLS/DASH manifest URLs, DRM license configuration and a short-lived HMAC media token scoped to the user, lesson, playback session and unique transcoding generation.
3. Manifests are loaded from the application, which verifies the current entitlement and playback-session freshness and rejects unsafe paths, external references and missing encryption signaling.
4. Encrypted CMAF init/segment requests go to `workers/media-edge`. The Worker validates token signature, audience/lesson, generation prefix, origin, asset path and token lifetime **before** a cache lookup. It serves only allow-listed encrypted `.m4s`/`init.mp4` assets from the private R2 binding and caches immutable output generations at the edge.
5. The media token is capped at 120 seconds. Revocation blocks new app grants and manifest authorization immediately; a token already issued to the edge can have a short remaining lifetime. A license already issued to a device may persist for its configured DRM duration and cannot be recalled from a compromised client instantaneously.

Production playback fails closed unless `MEDIA_EDGE_BASE_URL` is configured. Local development may use the slower same-origin fallback; it should not be used as the production high-throughput media path.

## Financial workflows and boundaries

Wallet purchases, wallet-funded subscriptions, immutable transactions, instructor earnings, platform commission, payout requests, refund records and settlement/reconciliation are represented in the database. External card payment collection, verified production webhooks, actual bank/PayPal/Wise payouts, provider-side refunds, chargebacks/disputes, tax reporting and accounting compliance require separate provider and operator integrations. Do not treat an internal ledger state as proof that an external payment or bank transfer occurred.

## Scaling requirements

- Run the web tier on infrastructure that supports production concurrency, build-time checks, observability and secure environment management.
- Keep uploads and playback bytes on R2/Cloudflare edge, not the app origin. Configure origin shielding/cache policy, exact-origin CORS and spend alerts.
- Scale transcoder workers independently from request traffic; start at one job per worker, then increase only after measuring CPU, RAM, scratch disk and queue delay on representative files.
- Use Supabase connection pooling, indexes, bounded pagination and monitoring. Set database resource alarms and restore-test backups.
- Before publishing any maximum-user claim, run load, spike, soak and failover tests on staging. Measure p95/p99 latency, DB saturation, cache hit ratio, R2 operations, transcoder queue age and license-provider rate limits.

## Known limitations

- No web app can guarantee blocking OS-level screen recording, camera capture or compromised endpoint extraction. DRM protects media encryption/decryption paths on supported clients; watermarking and telemetry are additional deterrence/detection only.
- The app does not yet include MFA, and financial rails still need external provider integrations.
- This source review does not establish a number of simultaneous users. Capacity depends on deployed Supabase/Vercel/Cloudflare plans, edge hit ratio, worker hardware, video profile, DRM provider quota and measured load tests.
