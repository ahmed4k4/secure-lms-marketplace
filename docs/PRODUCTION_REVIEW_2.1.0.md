# Production review — Archai Academy 2.1.0

## Release scope

- Next.js App Router / React, Supabase Auth + PostgreSQL RLS, Cloudflare R2, FFmpeg + Shaka Packager, Axinom Multi-DRM, Cloudflare media-edge worker.
- The production media path is: private source upload → server verification → isolated transcode queue → CENC encrypted CMAF renditions → private R2 generation prefix → authenticated LMS manifests → short-lived HMAC token → Cloudflare edge authorization/cache → DRM license/CDM.
- In production `MEDIA_EDGE_BASE_URL` is mandatory; without it playback is disabled instead of sending each media segment through the Next.js origin.

## Capacity settings and boundaries

- LMS application max source video size is 5,000 MB (5 GB) per upload; instructor storage quota defaults to 50,000 MB. These are application caps, not a claim that every worker host can safely transcode a 5 GB input. The transcoder validates source bytes, duration, dimensions and available scratch disk before processing. Size the temporary volume from representative worst-case videos; 50 GB or more is a starting operational allocation for a 5 GB source, not a guaranteed ceiling.
- Multipart upload uses 64 MiB parts and uploads directly to private R2; video bytes do not pass through Next.js request bodies. The application reserves instructor quota atomically in PostgreSQL under a per-user advisory lock. Abandoned reservations expire after two hours and are cleaned by daily maintenance.
- The edge worker serves only allow-listed encrypted init/segment objects. It verifies HMAC tokens before cache lookup; output generation UUIDs produce immutable cache keys. Manifests and licence acquisition remain protected application/provider requests.
- PostgreSQL RLS and indexes provide a tenant/security boundary. Serverless app nodes remain stateless; database connection/pool limits, Supabase compute, CDN hit ratios, R2 operations, FFmpeg worker slots and DRM-provider quotas must all be monitored.

## High availability and scale architecture

1. Run the Next.js app on a production plan with multiple regions or sufficient horizontal concurrency, CDN/static caching, and observability. Do not cache authenticated HTML or API responses.
2. Keep all media transfers direct to R2 and delivery at Cloudflare edge. Deploy the media-edge Worker with a custom HTTPS domain, exact `APP_ORIGIN`, an R2 binding and the same `PLAYBACK_HMAC_SECRET` as the app.
3. Run the FFmpeg/Shaka Packager worker separately from the web app with a non-root identity, one job per worker until measured, CPU/memory/tmp disk quotas, restart policy, bounded retries and alerting for queue age/failures. Scale workers horizontally from queue depth after testing.
4. Keep Supabase connection pressure under observation. Use pooled connections / Supavisor where appropriate, indexes and pagination for list pages, backups and tested restores. Avoid unbounded queries or large per-request fan-outs.
5. Track edge cache hit ratio, R2 Class B operations, egress, upload failures, processing duration, queue age, license failures, auth failures, p95/p99 route latency, DB connection saturation and 429/5xx rates. Set alerts and cost budgets.
6. Use the included `tests/load/k6-smoke.js` for an initial catalog/playback-grant smoke profile, then run broader k6 or equivalent load profiles on staging (anonymous catalog, login, search, dashboard, concurrent protected playback/license requests, upload initiation/parts/confirmation, Q&A and admin). Test step load, spike, soak and failure recovery. Record target concurrency, p95/p99 and error rates before advertising a capacity number.

## Security review additions

- Playback concurrency is reserved atomically in SQL with a per-user advisory lock; course review transitions now use ownership-checked RPCs.
- Form-data uploads are bounded while streaming rather than trusting `Content-Length`. Client IP extraction no longer trusts an arbitrary first `X-Forwarded-For` value; configure the trusted proxy to overwrite `CF-Connecting-IP`/`X-Real-IP`.
- Video quota is reserved transactionally before direct R2 upload, so concurrent instructor uploads cannot exceed the configured quota at reservation time.
- Shaka Player is bundled from the pinned npm package; remove runtime CDN loading. CSP/response security headers remain enabled.
- Keep MFA deliberately absent only if this is still a product requirement; for production staff accounts, use an external identity assurance policy or add MFA in a separately reviewed change. Admin accounts are high-value targets.

## Release test status (this artifact)

Static verification, the media-edge Worker smoke test, rendition-height regression tests, Node syntax checks, and a TypeScript transpile-only syntax pass are run in this environment. Global TypeScript `transpileModule` and Node syntax checks are also available. A complete `npm ci`, `tsc --noEmit`, ESLint, Vitest/PGlite, Playwright and `next build` require the repo-pinned Node 22.22.2 and all registry dependencies; the current work environment has Node 22.16.0, incomplete `node_modules`, and npm registry DNS/network failures. Therefore these full checks, live SQL migrations against Supabase, real Axinom Widevine/PlayReady/FairPlay licence acquisition, browser/device certification, and load/soak tests are NOT claimed as passed.

## External launch gates

- Regenerate and integrity-verify `package-lock.json` in a network-enabled Node 22.22.2 environment (`npm install --package-lock-only` then review `npm ci`). In this artifact 16 registry lock entries lack an `integrity` field because package metadata could not be refreshed in the offline environment; treat this regeneration as a mandatory release gate.
- Apply migrations 0022 and 0023 after prior migrations on staging; validate RLS, grants, RPC behavior, cleanup/renewals and quota reservations with integration tests.
- Deploy the media edge, set secrets, verify caching and exact-origin CORS.
- Process real videos and test DRM license acquisition on supported Chrome/Edge/Android and Safari/iOS devices with real provider credentials.
- Run security penetration testing, restore testing and representative load testing.

No web platform can guarantee prevention of OS-level recording, external cameras, compromised endpoints, or credential theft. DRM makes protected streams materially harder to copy; account hardening, detection, rapid revocation, backups and incident response remain necessary.
