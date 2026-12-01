# Multi-DRM and protected media — 2.1.0

## Processing path

The transcoder downloads the source from the private R2 bucket, validates it using `ffprobe`, creates adaptive renditions via FFmpeg and encrypts CMAF with Shaka Packager Common Encryption (`cbcs`). It writes the corresponding HLS/DASH protections for Widevine, PlayReady and FairPlay, validates manifest signaling and uploads only encrypted output under a unique `hls/<lesson>/<generation>/` prefix.

The Axinom Direct Key Model wraps the generated content key with the configured Communication Key. The database stores KID, IV and wrapped key material; the raw content key is transient in the trusted worker process/packager invocation. The worker must run non-root, isolated, with no Docker socket, restricted process visibility, bounded CPU/RAM/disk, and tightly scoped R2/Supabase credentials.

The player is imported from the locally bundled `shaka-player` npm package. The browser never downloads Shaka dynamically from a runtime CDN. License messages are signed server-side only after `can_access_lesson` succeeds. License persistence is disabled; license duration is configurable within the code-enforced 900–43200 seconds range.

## Delivery path and scale

The master and rendition manifests are served by the LMS after current entitlement, lesson availability, DRM metadata and playback-session checks. HLS/DASH paths are constrained and rewritten so that only encrypted CMAF init/segment requests go to `workers/media-edge`.

The edge worker:

- validates HMAC-SHA256 bearer tokens (maximum 120 seconds) scoped to a user, lesson, session and unique output generation;
- enforces the exact app origin, HTTP method and strict allow-listed path grammar;
- validates the token **before** checking its cache;
- reads only encrypted `.m4s` or `init.mp4` objects from a private R2 binding;
- caches immutable encrypted objects using generation-specific keys, while keeping manifests and licenses off this cache path.

Production playback fails closed when `MEDIA_EDGE_BASE_URL` is missing. This avoids accidentally routing every video segment through Next.js and its per-segment database work. The token can remain usable for up to 120 seconds after a server-side revocation; an already-issued DRM license may last up to its configured lifetime. Revocation is therefore not instantaneous for all bytes already delivered or decrypted on a device.

## Configuration

- `AXINOM_COMMUNICATION_KEY_ID`: actual Communication Key ID.
- `AXINOM_COMMUNICATION_KEY_BASE64`: base64 Communication Key value decoding to 32 bytes. Server-only; never `NEXT_PUBLIC_`.
- `AXINOM_LICENSE_WIDEVINE_URL`, `AXINOM_LICENSE_PLAYREADY_URL`, `AXINOM_LICENSE_FAIRPLAY_URL`: HTTPS license endpoints.
- `AXINOM_FAIRPLAY_CERTIFICATE_URL`: the valid certificate registered for the real FairPlay Streaming environment.
- `AXINOM_LICENSE_DURATION_SECONDS`: 900–43200 seconds, non-persistent license duration.
- `PLAYBACK_HMAC_SECRET`: high-entropy value of at least 32 characters. Set it both in the LMS environment and Cloudflare Worker secret store, with exactly the same value.
- `MEDIA_EDGE_BASE_URL`: the actual HTTPS custom domain for the media-edge Worker.

A source code ZIP cannot create Axinom credentials, the FairPlay certificate, Cloudflare custom domain, R2 binding, or deployment secrets. Do not assume DRM is enabled until a real source video is processed and successful license playback is verified on all target browser/device families.

## Upgrade order

1. Stop all old/unprotected transcoder instances.
2. Apply all unapplied migrations in ascending order through `0023_scale_capacity_and_limits.sql`. Migrations `0021`–`0023` change DRM metadata, playback/course workflow security and upload quota reservations.
3. Deploy `workers/media-edge` from `workers/media-edge/wrangler.toml`; set exact `APP_ORIGIN`, the private R2 binding, custom domain and Worker secret `PLAYBACK_HMAC_SECRET`.
4. Add Axinom secrets and `MEDIA_EDGE_BASE_URL` to the LMS host. Keep source media bucket private and use a distinct public covers bucket.
5. Build/start the transcoder image. Reprocess a test video and confirm `processing_status='ready'`, `drm_protected=true`, valid HLS/DASH manifest and encrypted CMAF objects.
6. Validate licenses and playback on Chrome/Android (Widevine), Edge/Windows if targeting PlayReady, and Safari/iOS/macOS (FairPlay). Also test entitlement revocation, expired tokens, concurrent stream limits, error recovery and manual quality selection.
7. Run static/type/lint/unit/database/e2e/build and load tests in the deployment environment before enabling customers.

## Cleanup warning

`npm run cleanup:legacy-hls` first reports derived objects under `hls/` without deleting anything. The explicit `--apply --confirm=DELETE-LEGACY-HLS` operation is destructive. Run it only after reviewing the exact objects and only when the new transcoder is stopped; it deletes all objects under `hls/`, including new protected generations if mistakenly run after the upgraded pipeline starts.

## Limitations

Multi-DRM materially protects the media bitstream on supported clients, but does not guarantee prevention of OS-level screen recording, external cameras, rooted/jailbroken clients or compromise of the viewing endpoint. Output restrictions and CDM security levels depend on provider policies, browser and device support. Validate HDCP/output policy with the provider. DRM also does not protect compromised credentials, weak user passwords, or an unsecured Super Admin account.

External provider account/billing, production FairPlay certification, R2 fees/limits, FFmpeg compute and security/operations work are outside source control. MFA is not included in this application; consider adding it for staff before production if account takeover risk is material.
