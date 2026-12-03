## 2.2.2 — Root cause of "no picture / duration 0:00 / stalls": live manifests

- The packager was writing LIVE manifests (`type="dynamic"`, `minimumUpdatePeriod=PT5S`) for on-demand lessons. Shaka treated every lesson as a live stream: `video.duration` was not finite (the player showed 0:00), the seek range slid, playback stalled and the manifest was re-downloaded every 5 s (visible as repeated `manifest.mpd` requests in the server log). Measured in headless Chrome with the same packaging: live manifest -> duration null, isLive true, 2 manifest requests in 7 s; static manifest -> duration 75.008, isLive false, 1 request.
- Fix 1 (new videos): `--generate_static_live_mpd` plus a worker check that refuses a dynamic manifest.
- Fix 2 (videos that already exist, no re-encode needed): the app converts a legacy dynamic manifest to a static one on the fly (`ensureStaticDash`, duration derived from the segment timeline), tested on real packager output.
- Three renditions (low / medium / high) instead of seven: 22 uploaded objects instead of 56 for the same video, faster encodes, smoother quality switching. Quality menu shows High / Medium / Low with the resolution.
- Player: the speed button no longer shows "0x" (Shaka sets playbackRate to 0 while buffering; that value is ignored), resume ignores a saved position at the very end, the per-second clock re-render is gone, and the watermark is now only the viewer's code (no background, quieter).
- `test:worker-e2e` additionally asserts a static manifest and at most three renditions.

## 2.2.1 — Resilience, security review and real end-to-end verification

- Course, quiz and assessment pages keep opening if migration 0024 has not been applied yet (fallback queries); the admin overview shows an unmissable "Database update required" notice.
- Migration 0025: `course_locked_lessons` is only answered for students who can access the course.
- Subscription-code redemption is throttled per account AND per IP.
- FairPlay HLS fix: the validator rejected every real playlist (packager comment header with a URL, and Widevine/PlayReady `data:` key lines). Comments are stripped, non-FairPlay key lines are dropped, and a playlist without a FairPlay key is refused.
- `npm run test:worker-e2e`: runs the real worker against fake R2/Supabase for CENC and CBCS and checks upload set, key storage, wrapping, manifest, and bit-exact decryptability. `tests/unit/hls-manifests.test.ts` validates the app against real packager output.
- `video:doctor` reports whether migration 0024 is applied. `docs/DRM_VERIFICATION.md` lists what is and is not verified.

## 2.2.0 — Platform features (see docs/UPGRADE_2_2_0.md, apply migration 0024 first)

- Subscription (access) codes: tables, atomic `redeem_access_code()` (single-use per account, limits, expiry, duration, disabled/expired/exhausted handling, never overrides an admin revocation), admin page with usage list and CSV export, student redeem box (dashboard and course page), per-course "requires a code" switch that also blocks the open-enrolment RPC. Codes are never readable by clients (no grants, service-role only).
- Video chapters and moments (`lesson_markers`, RLS by course ownership), instructor editor, seek-bar markers, current chapter label and a Chapters tab.
- Quiz-gated sequential unlock: `lesson_unlocked`, `course_locked_lessons`, `can_access_lesson` extended; lock icons in the sidebar and a "pass this quiz" message on locked lessons.
- Essay questions with points, manual grading (`grade_quiz_attempt`), feedback, notification; `submit_quiz_attempt` now weights points and marks attempts pending. Pending list in Assessments, student results page.
- Packaging: CENC (AES-CTR) is the default for Widevine/PlayReady (verified bit-exact decrypt); `DRM_PROTECTION_SCHEME=cbcs` re-enables FairPlay packaging; scheme stored per video (`drm_scheme`); Safari gets a clear message for CENC videos.
- Player: floating window (admin switch), chapter markers; password show/hide on login/register/reset; page entrance transitions; admin delete for unused unpublished courses.
- Fixes found by the real build/tests: a Server Actions file exported a sync function; the grading query used a wrong column (caught by the column-reference test).
- Tests: 14 new database tests (codes, markers RLS, gating, essays), marker time parsing; 114+ tests total. Verified in headless Chrome at 360/768/1366 px with no horizontal overflow.

## 2.1.15 — Playback diagnostics

- Player: "Copy diagnostics report" (device, GPU, Widevine cbcs/cenc capability, decode capability, live frame stats; no tokens or URLs) and an automatic on-screen hint when corrupted or heavily dropped frames are detected.
- Worker logs `encoder <version>: ... fps, GOP, CRF, preset, segments` for every job so you can confirm which settings produced a video.
- Correction: while a video is re-processed the playback gate is closed on purpose (the worker replaces the DRM keys), so lessons answer "being converted" until it finishes; wording in `video-requeue.mjs` fixed.
- Verified: packaged cbcs output decrypts bit-identically (PSNR inf) to the unencrypted encode. `docs/PLAYBACK_TROUBLESHOOTING.md` lists the device-side checks (graphics acceleration, chrome://gpu, media-internals).

## 2.1.14 — Real player and sharper, smoother video

- New player controls (`player-controls.tsx`): play/pause, seek bar with buffered range, 10s skip, volume, **playback speed 0.5-2x (remembered)**, **quality menu (Auto showing the live resolution, or a fixed rendition, highest first)**, fullscreen on the protected container (watermark stays), buffering spinner, auto-hiding bar, touch-sized buttons and a **playback stats overlay** (resolution, stream and estimated bandwidth, buffer ahead, dropped/corrupted frames, stalls) to tell network problems from decoder problems. Seek restrictions per lesson are respected.
- Encoder: constant frame rate (24-30 fps; variable-frame-rate phone/screen recordings made playback judder), CRF 21 with a bitrate ceiling (High profile) instead of a fixed average bitrate, higher ladder (720p 3500k, 1080p 6000k, 360p 1000k...), 4s GOP/segments for faster start and quicker quality switching, default preset `faster`. Verified on a test source: +1.6 dB PSNR at 720p, 4.000s segments, cbcs-encrypted DASH/HLS valid.
- `npm run video:reencode` re-encodes already playable videos with the new settings (they keep playing the old version until the new one is ready).

## 2.1.13 — Playback: device limit, stalls and blurry quality

- "This account is watching on too many devices" when moving between lessons: every lesson load (and every React dev double-mount) created a NEW random playback session, and each lived 90s, so navigation tripped the 2-stream limit. The session id is now one per browser tab (sessionStorage), reused across lessons, and a new `POST /api/playback/release` frees the slot on `pagehide` (sendBeacon).
- Stalls: every ~6s segment request re-ran six sequential database checks (rate limit, auth, access RPC, 3 queries). Segment authorization is now verified in full on each manifest request and cached for 15s per user+lesson+session. Revocation applies within 15s.
- Blurry start: Shaka assumed 1 Mbps and measured the slow protected-request latency as low bandwidth, so short videos stayed at 144-270p. ABR now starts from an 8 Mbps estimate; buffering goal 30s, rebuffering goal 3s, retry timeout 30s. Config validated against Shaka 5.3.4.
- Verified: the packaged cbcs output decodes with errors without the key and decodes cleanly with the key (the encryption pipeline does not corrupt the picture). Real Widevine playback remains untestable here.

## 2.1.12 — Fix: playback failed in every browser

- Root cause of "could not obtain a valid DRM license" in Chrome: the player called `player.isBrowserSupported()` on the instance, but in Shaka Player 5 it is a static method (`shaka.Player.isBrowserSupported()`), so it threw `TypeError: player.isBrowserSupported is not a function` before any manifest or license request. The player now uses the static check and the non-deprecated `new Player()` + `attach(video)`.
- Regression test `tests/unit/shaka-api.test.ts`.
- Not testable without a Widevine CDM in this environment: the actual license exchange in Chrome. Everything before it (library load, support check, configuration, manifest request) was exercised in headless Chrome.

## 2.1.11 — Player failure stage

- The player error box now also shows the failing stage (`load-library`, `configure`, `load-manifest`) and, for non-Shaka errors, a sanitized `Name: message` (URLs removed), so a generic "DRM error" can be traced to its real cause without dev-tools.
- Verified in a real Next.js production bundle and headless Chrome: Shaka 5.3.4 loads, accepts the app's exact configuration and requests the DASH manifest. (Chrome without a Widevine CDM stops at Shaka 6001, as expected.)

## 2.1.10 — Probe accuracy and one-command local start

- `drm:probe` now tests R2 CORS with a real presigned request and a browser-style preflight (works without bucket-admin permission) and no longer reports PlayReady as a failed credential check (its SOAP fault is identical for any malformed request); Widevine is the decisive check.
- `scripts/dev-up.ps1`: starts the transcoder container if needed, then `npm run dev`.

## 2.1.9 — Real DRM error visibility

- The player no longer hides the cause: the error box now shows the Shaka code and HTTP status (e.g. `Shaka 6008 (license, HTTP 403)`); a bug that dropped every Shaka error event into the generic "not ready" message was fixed (the error object is `event.detail`, not `event.detail.detail`). Only codes/status are shown, never URLs, tokens or provider bodies.
- `npm run drm:probe` checks the stored keys against your communication key, compares the manifest Key ID with the database, verifies R2 CORS for your app origin, and asks Axinom's license endpoints whether your signed token is accepted versus a forged one.

## 2.1.8 — Re-queue tool

- `npm run video:requeue` re-queues failed/stuck videos (closing superseded jobs) so a running transcoder processes them; `video:doctor` now flags videos that have no job waiting and prints their last error.

## 2.1.7 — Fix: every 16:9 video failed to transcode

- Root cause of "فشل تحويل الفيديو": the ffmpeg filter `scale=-2:H:force_original_aspect_ratio=decrease` produced an odd width for the 480p rendition of any 16:9 source (853x480) and libx264 rejects odd dimensions, so the whole job failed. The filter is now `scale=-2:H` (always even), centralised in `scaleFilter()` with a regression test.
- Verified by running the exact ffmpeg + Shaka Packager commands (packager v3.9.3, the same pinned binary as the Dockerfile) on landscape, portrait, no-audio and odd-size sources: all renditions encode, package with cbcs encryption, and the HLS/DASH validation checks pass. The R2 upload and Supabase status steps were not exercised.

## 2.1.6 — Transcoder image fix

- Fixed the transcoder Docker image crashing at start (`Cannot find module '/app/renditions.mjs'`): the Dockerfile copied only `transcode.mjs`. It now copies `renditions.mjs` too.
- `video:doctor` reports a crash-looping container as a failure (it previously said "running").

## 2.1.5 — Video doctor and one-command transcoder on Windows

- `npm run video:doctor` checks env values (Axinom key format, placeholders), Supabase migrations/queue state, R2 access, the source file of every waiting video and whether the transcoder container is running, then states the exact cause (e.g. "jobs queued 5+ min and never started: transcoder not running").
- `scripts/transcoder-up.ps1` builds the transcoder env from `.env.local` automatically (strips inline `# comments` that Docker env-files cannot parse, writes UTF-8 without BOM), then starts the container with Docker Desktop.

## 2.1.4 — Transcoder compose file

- Added `workers/transcoder/docker-compose.yml` and `.env.transcoder.example`, plus a step-by-step start guide (docs/TROUBLESHOOTING_VIDEO_AND_EMAIL.md §4).

## 2.1.3 — Mobile/tablet layout fixes (verified in a real headless browser)

- Root cause of "page wider than the phone": the sticky header overflowed (logo + language + logout + bell + menu) and widened the whole layout. The header is now compact below `sm`, the language switcher and logout move into a new `MobileMenu` drawer (closes on navigation, outside tap and Escape), and the desktop nav starts at `lg` (1024px) so tablets no longer overflow.
- Dashboard stat cards stack vertically on phones (numbers/labels were escaping their cards).
- Skip-link is anchored (`start-0 top-0`), preventing a phantom 1px scroll area; `body { overflow-x: clip }` and `img/svg/video { max-width: 100% }` added as a safety net; hero decoration clipped.
- Admin section navigation is one horizontally scrollable row on phones instead of four wrapped rows; wide admin/instructor tables scroll inside their own container.
- A search icon link covers 1024–1279px where the full search field is hidden.
- Clearer wording: the lesson page shows "Uploaded" for the source file and a separate processing status (queued/converting/ready/failed).
- Measured at 360, 390, 768 and 1366px in Arabic and English across public, student, instructor and admin pages: no horizontal overflow. Pages were rendered against a mock backend with sample data, so real-data edge cases (very long names, many items) still deserve a pass on staging.

## 2.1.2 — Video status visibility, e-mail link reliability, mobile tables

- Lesson page shows the real conversion state (queued / converting / failed + error), warns when a job has waited 10+ minutes without a worker, and offers an owner-checked **Retry processing** action (closes the stuck job, enqueues a new one, audited).
- Auth e-mail links no longer point to `localhost` when `NEXT_PUBLIC_SITE_URL` is missing/misnamed: `NEXT_PUBLIC_APP_URL` is accepted as an alias and a localhost default is replaced by the real request host.
- Added Supabase e-mail templates using `token_hash` so confirmation/reset links work in any browser and sign the user in directly through `/auth/callback`.
- Five admin/instructor tables are now horizontally scrollable on phones.
- New `docs/TROUBLESHOOTING_VIDEO_AND_EMAIL.md`.

## 2.1.1 — Build repair, test alignment and storage cleanup

- Fixed every TypeScript/ESLint blocker found on a real install: missing `avatar_url` in the session profile select, missing `Input` import on the wallet page, invalid `variant="primary"` on the finance console, missing exported `PlayerHandle` type, and an unsupported React prop (`onEnterPictureInPicture`) replaced by a native event listener.
- Realigned the PGlite RLS suite with the 0022 hardening (instructors can no longer write course workflow columns directly; they submit via `submit_course_for_review`, publication runs server-side with the service role) and fixed role setup for the single-role constraint. Result: 12/12 test files, 98/98 tests.
- Deleting a lesson or replacing its video now also removes the derived encrypted `hls/<lesson>/<run>/` output from R2 (new bounded `deleteObjectsByPrefix`), preventing orphaned storage cost.
- Middleware now gates `/wallet` and `/checkout` for anonymous visitors (pages and actions already enforced auth).
- Verified in this environment: `npm ci`, `tsc --noEmit`, ESLint (0 errors), Vitest incl. PGlite RLS, media-edge and transcoder tests, and `next build`. Still deployment gates: live Axinom licensing on real devices, Cloudflare media-edge deployment and k6 load runs.

## 2.1.0 — Full architecture review, Archai Software identity and scale harness

- Applied the Archai Design System V4 Software channel across the LMS: Carbon/Panel/Steel surfaces, restrained Arc Blue signal, approved Arabic/Latin/technical font families, component/card/pill radii, visible keyboard focus and reduced-motion behavior.
- Updated the pinned framework/player lines to Next.js 15.5.29, React 19.1.10 and Shaka Player 5.3.4; CI now reads the exact Node release from `.nvmrc`, runs the complete check script, performs a production build and fails on high-severity production dependency audit findings.
- Removed runtime Shaka CDN loading, restricted CSP image and DRM endpoint origins to HTTPS, limited remote image optimization to the configured covers host, and removed arbitrary external avatar URL writes.
- Added atomic playback-slot reservation and video upload quota reservations; bounded streaming body parsing; hardened profile-image ownership/cleanup; guarded course review transitions; and corrected low-resolution rendition selection and worker polling bounds.
- Added a k6 staging load-smoke harness for public catalog and authorized playback grants, with documented safe credential handling and metrics to observe. This is a test tool, not a claim of proven concurrency or capacity.
- Verification in this environment: static verification, media-edge security smoke tests, rendition-boundary tests, Node worker/script syntax checks and TypeScript transpile-only syntax checks passed. Full npm install/typecheck/ESLint/Vitest/PGlite/Next build, live Axinom/device DRM and load tests remain deployment gates.

## 2.0.0 — Axinom Multi-DRM and security hardening

- Replaced clear HLS-only playback with a closed-by-default Axinom Multi-DRM pipeline: Shaka Packager generates encrypted CMAF/HLS + DASH output for Widevine/PlayReady/FairPlay; the worker validates manifests and uploads only allow-listed encrypted outputs to the private R2 bucket.
- Added server-signed, short-lived Axinom entitlement/license messages; Direct Key Model wraps content keys with the server-only Communication Key, while only wrapped key material and identifiers are stored in the database.
- Protected HLS/DASH delivery now verifies lesson entitlement, session freshness, lesson availability, DRM state, key IDs and safe asset paths, and signs only encrypted segment/init requests for 75 seconds.
- Invalidated and re-queued legacy clear-HLS outputs via migration `0021_multi_drm_security.sql`; added an explicit dry-run-first cleanup script for legacy derived `hls/` objects.
- Hardened transcoder retries to disable stale playback metadata at start and after every failure; validates successful database updates before completing jobs. Fixed entitlement license-duration options to avoid the mutually-exclusive `start_datetime` + `duration` combination.
- Pinned the Shaka Packager release and verifies the binary SHA-256 checksum; documented isolated non-root worker deployment and the remaining need to self-host the pinned player script for high-assurance supply-chain controls.
- Static checks, 127-file TypeScript/TSX syntax transpilation, worker/script syntax checks, an entitlement-token signature/shape probe and JSON-lockfile validation passed. Full typecheck/lint/tests/Next.js build/live Axinom licensing/database integration remain unverified here because npm dependencies could not be installed in this offline environment and the installed runtime is Node 22.16.0 rather than the repo-pinned 22.22.2.

## 1.9.0 — Adaptive video, capture deterrence, and finance operations

- Added multipart uploads for large video files and a private FFmpeg/HLS transcoder worker with queued retries and heartbeats.
- Added authorized same-origin HLS manifests, short-lived segment URLs, selectable renditions, moving account watermarks, capture-deterrence signals, and playback security-event telemetry. These controls are deterrence, not DRM and cannot guarantee blocking OS-level screen capture.
- Added Super Admin settings for required watermarking, browser capture deterrence, HLS maximum output quality, and stream/storage controls.
- Added wallet-funded monthly/yearly subscriptions with scheduled renewals and past-due handling, instructor payout reservations, reviewed refund workflows, and daily reconciliation/earning settlement.
- Added a finance console and instructor earnings/payout pages. External payment-provider refunds and bank/provider payouts require the operator to execute the transaction externally and record its real reference; provider APIs, DRM, tax, and chargeback automation are not included.
- Added migration `0018_hls_transcoding_and_playback_audit.sql`, `0019_wallet_subscriptions_payouts_refunds.sql`, and `0020_video_controls_and_finance_hardening.sql`.
- Static validation and TypeScript syntax transpilation pass. Full dependency install, typecheck, lint, automated tests, production build, and live database migration/integration tests remain to be run in a Node `22.22.2` staging environment.

## 1.7.2 — Lint fixes and instructor profile photo field

- Fixed JSX comment-like text in the account security and admin categories headings, resolving `react/jsx-no-comment-textnodes`.
- Removed the unused `buttonVariants` import from the admin overview.
- Added an HTTPS profile-photo URL field to the account profile form, validated on the server and stored in the existing `profiles.avatar_url` column.
- Displayed the instructor avatar on the public instructor page, with initials as a fallback.
- Verification: static verification passed. Full ESLint/typecheck/test/build require dependencies installed under Node 22.22.2 or newer and were not run in this packaging environment.

## 1.7.1 — TypeScript build fixes

- Made `ActionForm` children optional so action-only forms (for example, sign out other sessions and approve a category request) typecheck without artificial visible fields.
- Added `cover_url` to the public course detail query so the course cover uses a selected field rather than an unavailable property.
- Added `cover_url` to the dashboard's normalized enrolled-course type.
- Updated the PGlite RLS test to read the result from `Results.rows[0]`.
- Verification: static checks and TypeScript/TSX syntax transpilation are run for this release. Full `npm run typecheck`, lint, tests, and production build could not be fully run in this packaging environment because `npm ci` timed out; the runtime here is Node 22.16.0 but the project requires Node 22.22.2 or newer.

## 1.6.0 — Admin/instructor operations and directory repair

- Admin user directory now enumerates Supabase Auth accounts as the source of truth, supports search by name/email/ID plus role/status filters, and reports data-access failures instead of silently showing an empty table.
- Added safe repair for legacy accounts missing a profile or role row. Missing roles are assigned only the least-privileged student role; an instructor-role account missing its instructor profile is reconstructed as pending, never auto-approved.
- Instructor administration now includes all instructor-role accounts, approval state, owned-course counts, and direct account/course navigation.
- Expanded the Super Admin overview with course drafts/review/published counts, quiz/assignment/submission metrics, pending category requests, recent courses, and operational quick actions.
- Added an administrator course-creation flow that assigns the draft to a selected active instructor, checks server-side permissions, and audits the action. Courses remain drafts and are not automatically published.
- Expanded the instructor dashboard with assessment, grading, student enrollment and Q&A summaries, plus direct links to course editor, students, assessments and questions. Existing quiz creation, question management, assignment publishing and grading flows remain in the per-course assessment manager.
- Added static checks for admin directory repair and instructor-owned admin course creation.
- External research aligned security review with Supabase redirect/auth guidance and OWASP API authorization guidance; additional recommendations are documented in the admin audit report.
- Verification: static checks and TypeScript transpile/syntax checks passed. Full `npm ci`, typecheck, lint, unit/e2e tests and production build remain unverified because package installation timed out in this environment and available Node is 22.16.0 while `.nvmrc` requires 22.22.2.

## 1.5.0 — Authentication repair and merge reconciliation

- Added localized, actionable Google/GitHub disabled-provider and redirect-configuration messages.
- Improved email delivery/rate-limit/redirect diagnostics for registration and password reset.
- Added Supabase Auth URL/provider/SMTP setup guide and `npm run auth:config` helper.
- Preserved newer R2/security/workflow implementation while including the older project's visual regression screenshots and documenting why conflicting old server components were not copied wholesale.
- No MFA/2FA flow added.

# Changelog

## 2.1.0 — Production review, edge media delivery and Archai Design System V4

- Updated Next.js / React to patched pinned versions and bundled Shaka Player from npm rather than runtime CDN loading.
- Added a Cloudflare media-edge Worker for HMAC-authorized encrypted CMAF segment delivery and edge caching; production playback now fails closed unless the edge endpoint is configured.
- Hardened large uploads with PostgreSQL atomic per-instructor quota reservations, expiry/cancellation handling, bounded multipart form parsing, and stronger cleanup.
- Made playback-session reservation atomic, added ownership-checked course submission/withdrawal workflows, improved trusted-proxy IP handling and adjusted response security headers.
- Applied Archai Design System V4 Software-channel tokens: Carbon/Panel/Steel surfaces, Arc Blue, font stack, 4px spacing system, semantic 16/28/99px radii and bilingual wallet navigation.
- Increased default application video cap to 5 GB and instructor quota to 50 GB, while keeping transcoder duration/resolution/scratch-disk checks. These are configurable limits, not measured capacity claims.
- Added production review and V4 design-system documentation.
- Verification: static checks and Cloudflare edge smoke tests passed; full npm install, typecheck, lint, test suite, SQL integration, Next.js production build, actual DRM device testing and load tests could not run in this environment.


## 1.4.0 — merged and performance-tuned

- Consolidated the supplied `lms-marketplace` project with the prior Archai Academy release, retaining the richer learning workflows while keeping MFA/TOTP removed as requested.
- Disabled automatic Next.js prefetch on every catalog card to avoid bursts of expensive course-detail requests.
- Enabled allow-listed Next.js image optimization for public R2 cover domains and kept original cover files cached immutably in R2.
- Replaced an exact unread-notification count on every page with a targeted one-row probe.
- Added server-side, on-demand Q&A loading so a lesson's initial render no longer fetches discussions, replies, author profiles and staff memberships until Q&A is opened.
- Removed duplicate middleware auth calls for API requests; every API route continues to verify identity and authorization itself.
- Added additive database indexes for high-frequency notification, catalog and instructor-question queries.
- Added a route-level loading skeleton and tightened lesson-resource/note result limits.
- No real payment processing was introduced; paid checkout remains a labelled Phase 2 placeholder.

## 1.3.0 — LMS polish and feature consolidation

- Apply Archai Design System v2.0 tokens across the LMS: Carbon/Panel/Steel surfaces, restrained Arc Blue and Copper accents, typography, responsive navigation, footer, and reduced-motion/accessibility affordances.
- Add server-side, same-origin course-cover uploads to a dedicated public R2 bucket; validate raster file signatures and document the public URL requirement.
- Keep lesson videos and resources in a private R2 bucket with short-lived, authorized upload/playback URLs.
- Keep account MFA/TOTP out of application routes and gates; retain password/email authentication and role/permission checks.
- Enforce one platform role per account and keep role assignment behind the admin RPC/bootstrap process.
- Support instructor category proposals with an approval hold while allowing the instructor to continue editing; switching to an already-approved category permits the normal review workflow.
- Add free, one-time, monthly, and yearly course pricing metadata via a transactional RPC. Payments and subscription charges remain disabled in phase 1.
- Add regression coverage for single-role accounts, category-hold workflow, and pricing model metadata.
- Update setup/security/testing documentation; the current packaging environment could not finish npm dependency installation, so full typecheck/lint/test/build results remain unverified.

## 1.4.1 — Social sign-in and auth polish
- Added optional Google and GitHub OAuth entry points to login and registration.
- Provider OAuth redirects use the existing callback route and safe internal return-path validation.
- Documented provider setup, callback allow-lists, and secret handling. MFA/TOTP remains intentionally absent.

## 1.6.1 — Supabase service-role privileges

- Added migration `0015_service_role_privileges.sql` to grant the server-only `service_role` explicit access to existing and future public-schema tables, sequences, and functions.
- Kept RLS enabled and avoided granting these privileges to `anon` or `authenticated`.
- Added a deployment guide to resolve `permission denied for table profiles/courses` and verify the correct server key/project pairing.

## 1.6.2 — Course review and publication workflow hardening

- Course approval now performs its privileged write only after the signed-in reviewer passes `courses.review` permission checks.
- Approval validates that the course has an approved category, no pending category request, at least one lesson, and an active instructor profile.
- Review failures are logged with safe diagnostic fields; notification failures no longer make a successfully approved course appear to have failed.
- Revalidates admin overview, course catalog, and course editor paths after review decisions.

## 1.7.0 — Optional learning controls

- Preserves the course review workflow fixes from v1.6.2.
- Adds optional lesson availability windows enforced by the playback-grant API.
- Adds per-lesson moving student watermark toggle and seek restriction.
- Adds instructor settings for quiz duration, per-question timer configuration, attempt limit, shuffle, and availability.
- Adds assignment due date, duration, availability, and late-submission preference.
- Adds migration `0016_optional_learning_controls.sql`.
- Browser controls are deterrents only; external screen recording cannot be reliably blocked by a website. Server-enforced exam timing/essay grading and adaptive multi-quality video transcoding still require dedicated implementation.
