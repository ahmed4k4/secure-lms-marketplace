# Security

## Honest limitations (read first)

- **DRM is now integrated in the delivery design, not a screenshot blocker.** With valid Axinom configuration and a successfully processed asset, the worker encrypts CENC media for Widevine, PlayReady and FairPlay; the player requests short-lived licenses. A lesson is not playable unless its database state confirms DRM-protected output. OS-level screen capture, rooted/jailbroken devices, external cameras and compromised endpoints cannot be universally prevented.
- **DRM requires provider setup.** Configure the server-side Axinom Communication Key and a registered FairPlay certificate, run the signed/verified Shaka Packager worker, and verify license playback on real devices before production. A successful TypeScript or static check alone does not prove an Axinom license can be acquired.
- **Segment access uses short-lived HMAC bearer tokens**, scoped to one user, lesson, playback session and unique transcode generation. The Cloudflare media-edge verifies the token before serving only allow-listed encrypted CMAF objects; encrypted immutable segments can then be cached at the edge without routing every media byte through a Next.js function. Manifests remain same-origin and are re-authorized against current entitlements and session freshness. The edge token is valid for at most 120 seconds, so entitlement/session revocation can have a short propagation window. Do not make `R2_BUCKET` public.
- A valid license allows the supported DRM CDM to decrypt the media on that device. License duration is configurable; segment access is independently re-authorized, but already downloaded data and issued licenses cannot be recalled instantaneously.
- Video duration/metadata from the upload form is not trusted for rendition generation; the separate worker uses `ffprobe`, caps the target resolution with the Super Admin setting and fails closed on malformed/unprotected output.

## Threat → control map (OWASP-oriented)

| Risk | Controls (where) |
|---|---|
| **Broken access control / IDOR / BOLA** | RLS on every table with minimal grants (`0003_rls.sql`); `can_manage_course`, `has_course_access`, `can_access_lesson` in SQL; server checks repeated in `lib/media.ts`; ids never trusted (uuid-validated, re-authorized). Tests: `tests/db/rls.test.ts`, `tests/e2e/security.spec.ts`. |
| **Privilege escalation / mass assignment** | Role tables not client-writable; column-level `UPDATE` grants; zod schemas strip unknown keys; `enforce_course_status` trigger; super admins can't be modified from the UI. |
| **Authentication failures** | Supabase Auth, email confirmation, generic login/reset responses (no user enumeration), per-IP throttles, password ≥ 10, single-role authorization and explicit permission checks (MFA intentionally omitted), session revocation on password change. |
| **Injection** | Parameterised PostgREST/SQL only; PostgREST filter input sanitised (`catalog`, `admin/users`, `audit`); no `dangerouslySetInnerHTML`; user text rendered as text (`whitespace-pre-wrap`). |
| **XSS** | Nonce-based CSP with `strict-dynamic` (no `unsafe-inline`/`eval` for scripts in production), React escaping, uploads restricted to an allow-list (no HTML/SVG/JS) and served as attachments. |
| **CSRF** | Supabase cookies are `SameSite=Lax`; mutating route handlers additionally require a same-origin `Origin` and reject `Sec-Fetch-Site: cross-site` (`lib/security.ts`); Server Actions use Next's built-in Origin/Host check. |
| **SSRF / open redirect** | No server-side fetch of user URLs; `safeNext()` allows only same-site relative redirects. |
| **Sensitive data exposure** | Service-role key, R2 keys, HMAC secret, and Axinom Communication Key are server-only; raw content keys are transient in the isolated worker and are never written to the DB or R2; only Communication-Key-wrapped `encrypted_key` values are stored; signed URLs are not logged; IPs stored only as keyed hashes. |
| **Abuse / DoS** | DB-backed rate limits (login, register, reset, upload, playback, progress, download, quiz); bounded streamed JSON/multipart request bodies; per-file/duration/quota limits; PostgreSQL advisory-lock quota reservations; atomic per-account playback reservations. |
| **Webhook replay/forgery (phase 2)** | `payment_events` unique `(provider,event_id)`; endpoint disabled (501) until a verified implementation exists. |
| **Auditability** | `audit_logs` (append-only trigger; no client write access) for role changes, suspensions, approvals, grants/revocations, settings, uploads, playback grants, concurrency denials, sharing alerts. |
| **Supply chain** | Exact npm pins + committed lockfile; Shaka Player is imported from the pinned local npm package (no runtime player CDN script); the transcoder pins Shaka Packager and verifies its published SHA-256 checksum. Regenerate and review the lockfile in a network-enabled environment, enable dependency update alerts, scan the SBOM and pin container images by digest before production. |

## Community features

Q&A, notes and announcements are plain text (rendered with React escaping, no HTML/Markdown). Posting needs an active entitlement or manager rights, checked by RLS; `user_id` must equal the caller; replies and notes derive `course_id` server-side; per-user rate limits apply (questions 8/5 min, replies 15, notes 30). Only first names of students are shown to other students (instructors see full names). Notes are never readable by instructors.

## Security headers

Set in `next.config.mjs` (HSTS, nosniff, X-Frame-Options DENY, Referrer-Policy, Permissions-Policy, COOP) and `src/middleware.ts` (per-request-nonce CSP: `default-src 'self'`, `frame-ancestors 'none'`, `object-src 'none'`, `form-action 'self'`, `connect-src` includes only configured Axinom license/certificate and media-edge origins plus Supabase; scripts are served from the app itself through the nonce/strict-dynamic policy). R2 CORS should list only your origins.

## Pre-launch checklist

- [ ] All secrets set only in Vercel/host env; `.env.local` never committed; service-role key rotated if ever exposed.
- [ ] R2 media bucket private; separate public covers bucket; S3 token scoped to the required buckets; exact-origin CORS; clear legacy outputs removed only after confirming the new pipeline is healthy.
- [ ] Cloudflare `workers/media-edge` deployed with R2 binding, exact `APP_ORIGIN`, and a random `PLAYBACK_HMAC_SECRET` identical to the app secret; set `MEDIA_EDGE_BASE_URL` to its HTTPS custom domain. Production playback fails closed if this is absent.
- [ ] Axinom: real Communication Key ID/value configured on the web app and worker, registered FairPlay certificate, and non-persistent license duration chosen.
- [ ] Worker: pinned Shaka Packager image built and checksum verified; test package validates encrypted HLS/DASH and license playback on Chrome, Edge/PlayReady as targeted, and Safari/FairPlay.
- [ ] Supabase: confirm email on, redirect URLs exact, custom SMTP, password min length ≥ 10, backups understood (see OPERATIONS).
- [ ] Super Admin created via script and has only the `super_admin` role. MFA is not included in this build; compensate with a unique strong password, custom SMTP/verified recovery URLs, rate limiting, session revocation, account suspension, audit logs, and least privilege.
- [ ] Run the manual checklist in `TESTING.md` on staging with two instructors and two students; attempt cross-tenant access directly via API.
- [ ] Spend/usage alerts on Cloudflare, Supabase, Vercel.
- [ ] Decide TTL / concurrent streams / sharing-block settings for your risk appetite.
- [ ] External penetration test before enabling payments.

## Responding to leaks

Pirated footage with a visible `ID-XXXXXXXXXX` → `npm run watermark:resolve -- ID-XXXXXXXXXX` → review the account in Admin → suspend (bans auth, blocks all requests immediately) and revoke entitlements (also drops live playback sessions). Rotate `PLAYBACK_HMAC_SECRET` only if you accept that previously issued watermark IDs stop resolving.
