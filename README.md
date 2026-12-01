# Archai Academy — Secure Multi-Instructor LMS Marketplace

A production-oriented learning marketplace where independent instructors publish courses, students learn from encrypted video, quizzes and assignments, and a Super Admin governs users, quality, commissions and the platform wallet. The finance layer supports wallet purchases, wallet-funded subscriptions, instructor payout requests and controlled refund/reconciliation workflows; external payment gateways and actual bank transfers still require separate provider integrations.

| Layer | Choice |
|---|---|
| App | Next.js 15 (App Router) · React 19 · TypeScript · Tailwind CSS 3 · shadcn-style components |
| Backend | Next.js Route Handlers + Server Actions (Node runtime), modular `src/lib` services |
| Data & auth | Supabase PostgreSQL, Supabase Auth (password + email confirmation/recovery; no MFA), Row Level Security |
| Video & files | **Cloudflare R2** private object storage + FFmpeg/ Shaka Packager worker + Axinom Multi-DRM (Widevine / PlayReady / FairPlay); public covers use a separate bucket |
| Hosting | Vercel (preview + production) |
| Tests | Vitest + React Testing Library + PGlite (real Postgres engine) + Playwright |

Arabic (RTL) and English (LTR) are first-class, and the whole UI follows the **Archai Design System V4 — Software channel** (Carbon surfaces, Arc Blue signal, Readex Pro / IBM Plex Sans Arabic / Unbounded / JetBrains Mono, 4px spacing, 16/28/99px radii and reduced-motion-aware transitions). See [`docs/ARCHAI_DESIGN_SYSTEM_V4.md`](docs/ARCHAI_DESIGN_SYSTEM_V4.md), [`docs/PRODUCTION_REVIEW_2.1.0.md`](docs/PRODUCTION_REVIEW_2.1.0.md), and the security/operations guides.

![Home](docs/screenshots/home-en.jpg)
![Course page (RTL)](docs/screenshots/detail-ar.jpg)

### Learning experience
Course page with *what you'll learn*, requirements, audience, accordion curriculum with durations, rating breakdown and a sticky purchase card · catalog with sidebar filters, sorting and active-filter chips · player with resume, keyboard shortcuts, autoplay-next, private timestamped **notes**, per-lesson **Q&A** with the instructor, **announcements**, downloads · dashboard with "pick up where you left off" · verifiable certificates (printable light theme).

> **Important — storage is not DRM.** R2 only stores files. To process protected lessons, configure an Axinom DRM environment, set the server-only DRM variables, and run the separate FFmpeg/Shaka Packager worker described in [`workers/transcoder/README.md`](workers/transcoder/README.md). The worker creates encrypted CMAF/HLS + DASH with Widevine/PlayReady/FairPlay and uploads only encrypted outputs. A separate Cloudflare media-edge Worker verifies short HMAC bearer tokens before delivering immutable encrypted CMAF segments from R2 with edge caching. Production playback fails closed unless that media edge and the real DRM provider configuration are deployed. DRM does not guarantee prevention of OS-level screen capture or external cameras. See [`docs/MULTI_DRM_SECURITY_2.1.0.md`](docs/MULTI_DRM_SECURITY_2.1.0.md).

---

## 1. Prerequisites

- Node.js 22.22.2 or newer (see `.nvmrc`) and npm
- A free [Supabase](https://supabase.com) project
- A free [Cloudflare](https://dash.cloudflare.com) account with R2 enabled (R2 requires a payment method on file, but the free tier — 10 GB storage, 1M Class A / 10M Class B ops per month, **zero egress fees** — covers an initial launch)

## 2. Supabase setup

1. Create a project. Copy the Project URL and anon key; keep the service-role key server-only.
2. Apply every file in `supabase/migrations/` in ascending order (`0001` through `0023`) using the Supabase SQL editor or `npx supabase db push`. Do not re-run older migrations against a database that already recorded them as applied.
3. Optional sample categories: run `supabase/seed.sql`.
4. Authentication → URL Configuration: set Site URL to `NEXT_PUBLIC_SITE_URL`; allow `http://localhost:3000/auth/callback`, `http://localhost:3000/reset-password`, and matching production URLs. Supabase redirects must exactly match configured allow-list entries.
5. Authentication → Providers → Email: choose your email-confirmation policy. Configure custom SMTP for reliable invites, confirmation messages, and password recovery. The built-in mailer is intended for testing, not production. Set a minimum password length of 10+.

## 3. Cloudflare R2 and media-edge setup

1. Create a private bucket for lesson videos/resources (example: `lms-course-videos`). Never enable public access for this bucket.
2. Create a separate covers bucket (example: `lms-public-covers`). Course covers are public assets; expose only this bucket using an `r2.dev` URL for development or a custom domain for production. Put that exact public base URL in `R2_COVERS_PUBLIC_URL`; do not use the S3 endpoint (`*.r2.cloudflarestorage.com`) as the public image URL.
3. Create an R2 API token with Object Read & Write permissions scoped only to the two required buckets. Copy credentials to server-only `.env.local`.
4. The app uploads covers through the same-origin Next.js API (no browser-to-R2 CORS preflight for covers). Video/resource uploads use signed browser PUT URLs; apply `r2-cors.json` to the private bucket and replace `YOUR-PRODUCTION-DOMAIN`.
5. (Recommended) Configure Cloudflare usage/spend alerts.
6. Deploy `workers/media-edge` with an R2 binding to the same **private** bucket, set `APP_ORIGIN` to the exact LMS origin, store the same `PLAYBACK_HMAC_SECRET` using Wrangler secrets, and configure a dedicated HTTPS custom domain. Set `MEDIA_EDGE_BASE_URL` to that domain in the LMS host. Production playback is intentionally disabled until this is configured. See `workers/transcoder/README.md`.

## 4. Configure and run

PowerShell on Windows:

```powershell
npm ci
Copy-Item .env.example .env.local  # fill in the values; never commit this file
npm run dev                        # http://localhost:3000
```

macOS/Linux:

```bash
npm ci
cp .env.example .env.local
npm run dev
```

Generate the two random secrets with `openssl rand -hex 32` (`PLAYBACK_HMAC_SECRET`) and `openssl rand -hex 24` (`CRON_SECRET`).

### Create the Super Admin (once)

```bash
npm run bootstrap:admin -- you@example.com "Your Name"
```

The bootstrap script provisions exactly one `super_admin` role for the bootstrap account. Sign in at `/login`; admin permissions are checked server-side and in Postgres RLS. This application intentionally has no two-factor authentication.

1. **Admin → Categories** (or run `seed.sql`).
2. **Admin → Instructors → Invite instructor** (an email invitation lets the instructor set their first password securely).
3. Instructor: create a course → add sections/lessons → upload videos → *Submit for review*.
4. Admin: **Courses → Approve & publish**. Students can browse and enroll in free courses or use the wallet for supported one-time/subscription plans. Real external payment collection still requires integrating and testing a payment provider.


### Troubleshooting sign-in / sign-up

| Symptom | Fix |
|---|---|
| `Could not find the function public.rate_limit_hit … in the schema cache` | Run `supabase/tools/diagnose.sql`. If a function is missing, apply all unapplied migration files in numeric order. Then run `notify pgrst, 'reload schema';`. (The app now keeps sign-in working while the limiter is briefly unavailable.) |
| Login succeeds but you bounce back to `/login` | The auth user has no `profiles` row (created before migrations). The app now self-heals this; you can also run `supabase/tools/repair_and_promote_admin.sql`. |
| Register "works" but no e-mail arrives | Supabase's built-in mailer only sends to a few team addresses. For local testing turn off *Confirm email* (Auth → Providers → Email) or create users in Authentication → Users with *Auto Confirm User*. Configure custom SMTP for production. |
| `npm run bootstrap:admin` | Reads `BOOTSTRAP_SUPER_ADMIN_EMAIL/PASSWORD/NAME` from `.env.local`; add `--reset-password` to set the password on an existing user. |
| Language | The language switch is the button in the header (cookie-based); there are no `/ar` URLs. |
| Node engine / `EBADENGINE` warning | Install Node `22.22.2` or newer as pinned in `.nvmrc`, then remove `node_modules` and reinstall. |

## Performance notes

- Course-card navigation prefetch is disabled to avoid dozens of resource-heavy server renders firing at once on catalog pages.
- Cover images use the Next.js optimizer when `R2_COVERS_PUBLIC_URL` is set to the public r2.dev/custom domain; original images are immutable cached R2 objects.
- Lesson Q&A requests load only when the Q&A tab is opened and are bounded to recent threads/replies; each request independently verifies course access.
- API routes perform their own server-side auth checks, so middleware skips the redundant Supabase `getUser()` call on `/api/*`.
- The performance indexes are included in the ordered migration history; `0022` adds atomic playback/course workflow checks and `0023` adds scalable storage accounting and atomic upload-quota reservations. Apply only unapplied migrations in ascending order; do not manually replay `0014_performance_indexes.sql` on an already-migrated database.

## 5. Scripts

| Command | Purpose |
|---|---|
| `npm run dev` / `build` / `start` | Next.js |
| `npm run bootstrap:admin -- EMAIL "Name"` | Provision the initial Super Admin; first use only |
| `npm run check` | Typecheck + ESLint + Vitest unit/database suites |
| `npm run verify:static` | Migration order, MFA-removal, i18n-key parity and key security-path checks |
| `npm test` | Unit, component and database/RLS tests (PGlite, no external service needed) |
| `npm run test:e2e` | Playwright HTTP/security tests against a running build (see `docs/TESTING.md`) |
| `npm run watermark:resolve -- ID-XXXXXXXXXX` | Map a leaked watermark back to an account |

## 6. Deploy (Vercel)

Import the GitHub repo, set the environment variables from `.env.example` (Production + Preview), set `NEXT_PUBLIC_SITE_URL` to the real URL, and add that URL to Supabase redirect URLs and the R2 CORS policy. `vercel.json` registers a daily cron for `/api/cron/maintenance` (Vercel passes `CRON_SECRET` automatically). Full checklist: [`docs/OPERATIONS.md`](docs/OPERATIONS.md). Auth and storage setup: [`docs/AUTH_AND_STORAGE_SETUP.md`](docs/AUTH_AND_STORAGE_SETUP.md).

> Vercel's free *Hobby* plan is for non-commercial use. Confirm the hosting plan and applicable terms before using the platform commercially or accepting payments.

## 7. Project layout

```
supabase/migrations/   0001–0016 core schema/RLS/learning/admin controls · 0017 wallet/revenue · 0018 playback/transcode · 0019 subscriptions/payouts/refunds · 0020 finance/video hardening · 0021 Multi-DRM metadata/requeue · 0022 atomic playback and review workflow · 0023 scale limits and upload quota reservations
src/app/               routes (public, learn, instructor, admin, api)
src/actions/           server actions (auth, instructor, learning, admin)
src/lib/               auth, api wrapper, media (upload/playback), r2, rate-limit, audit, i18n, validation, payments contract
src/components/        UI primitives, player, uploader, quiz, Q&A, cover uploader
tests/                 unit · db (RLS) · e2e (HTTP security)
scripts/               bootstrap-super-admin, resolve-watermark
docs/                  ARCHITECTURE · SECURITY · OPERATIONS · TESTING
```

## 8. Status and known limitations (honest summary)

**Validation included in this source package:** a static verification script (`npm run verify:static`), unit tests for input/media rules, and PGlite-based database/RLS tests designed to execute all SQL migrations. Run `npm run check`, `npm test`, `npm run test:e2e`, and `npm run build` in a clean Node 22.22.2+ environment before deployment; do not treat the static script as a substitute for these checks.

**Must be verified in your environment before production:** clean dependency installation and lockfile integrity; migration execution against a disposable Supabase database; real Supabase invite/confirmation/password-recovery e-mails; cover upload to a correctly configured public covers bucket; private browser media upload/playback; Arabic/English mobile layouts; and screen-reader/keyboard checks. The sandbox used to prepare this build did not have a complete npm dependency install or your live Supabase/R2 credentials, so those provider integrations are not claimed as passed.

**Known limitations / external integrations still required:** real card payments, payment webhooks, automatic bank/PayPal/Wise transfers, provider-side refund execution, taxes and dispute/chargeback handling are not enabled by this code alone; those are external-provider workflows. DRM requires valid Axinom credentials and a registered FairPlay certificate plus the separate worker. Bundle/membership checkout and co-instructor management remain outside this release. Video duration is checked in the worker with ffprobe (upload duration metadata alone is not trusted for transcoding).
