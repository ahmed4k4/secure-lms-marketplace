# Private multi-DRM video pipeline (Axinom + Shaka Packager)

The website does not serve uploaded MP4 files to learners. A separate long-running worker downloads the source from a **private** Cloudflare R2 bucket, creates ABR renditions, encrypts them with Common Encryption (`cbcs`) for Widevine/PlayReady/FairPlay using Shaka Packager, validates manifests and encryption tags, and uploads only the encrypted CMAF/HLS/DASH outputs. The worker generates a unique 128-bit content key, KID and IV for each processing run. It uses Axinom's supported **Direct Key Model**: the content key is wrapped using the Axinom Communication Key with AES-CBC/no padding and KID bytes as wrapping IV. Only the wrapped `encrypted_key`, KID and IV are written to Supabase; the content key exists only in worker memory and the packager process arguments and is removed with the job's temporary workspace. Because the raw key is passed to Shaka Packager as a command argument, run the isolated worker on a trusted host, as a non-root user, with restricted process visibility; host administrators can still inspect privileged process state.

> This configuration needs a real Axinom DRM environment with a Communication Key and a registered FairPlay certificate. A generated config file cannot create these provider credentials. Playback fails closed if a video is not DRM-protected or the license configuration is missing.

## 1. Axinom configuration

In your Axinom Mosaic DRM environment, obtain the **Communication Key ID** and its **Communication Key value**. The communication key value is expected here as base64 and must decode to 32 bytes. Configure exactly the same pair in the website and transcoder environment:

```dotenv
AXINOM_COMMUNICATION_KEY_ID=xxxxxxxx-xxxx-xxxx-xxxx-xxxxxxxxxxxx
AXINOM_COMMUNICATION_KEY_BASE64=BASE64_VALUE_FROM_AXINOM
AXINOM_LICENSE_WIDEVINE_URL=https://drm-widevine-licensing.axprod.net/AcquireLicense
AXINOM_LICENSE_PLAYREADY_URL=https://drm-playready-licensing.axprod.net/AcquireLicense
AXINOM_LICENSE_FAIRPLAY_URL=https://drm-fairplay-licensing.axprod.net/AcquireLicense
AXINOM_FAIRPLAY_CERTIFICATE_URL=https://YOUR-HTTPS-DOMAIN/fairplay.cer
```

Set the actual FairPlay certificate URL registered in your Axinom environment. Axinom's evaluation certificate is for testing only and must not be assumed suitable for production. Never use `NEXT_PUBLIC_` on a secret, commit real values, or expose the Communication Key to the browser. The frontend receives only a short-lived signed license-service token scoped to the lesson's wrapped key IDs.

## 2. Build and run the worker

Build the image from the project root. The Dockerfile downloads a pinned Shaka Packager release and verifies its official SHA-256 checksum before installing it:

```sh
docker build -f workers/transcoder/Dockerfile -t archai-lms-transcoder:2.1.0 .

docker run -d --name archai-lms-transcoder --restart unless-stopped \
  --read-only --tmpfs /run:rw,noexec,nosuid,size=64m \
  -v /srv/lms-transcoder-work:/tmp:rw,nosuid,nodev \
  --memory=10g --cpus=4 \
  -e NEXT_PUBLIC_SUPABASE_URL="$NEXT_PUBLIC_SUPABASE_URL" \
  -e SUPABASE_SERVICE_ROLE_KEY="$SUPABASE_SERVICE_ROLE_KEY" \
  -e R2_ACCOUNT_ID="$R2_ACCOUNT_ID" \
  -e R2_ACCESS_KEY_ID="$R2_ACCESS_KEY_ID" \
  -e R2_SECRET_ACCESS_KEY="$R2_SECRET_ACCESS_KEY" \
  -e R2_BUCKET="$R2_BUCKET" \
  -e AXINOM_COMMUNICATION_KEY_ID="$AXINOM_COMMUNICATION_KEY_ID" \
  -e AXINOM_COMMUNICATION_KEY_BASE64="$AXINOM_COMMUNICATION_KEY_BASE64" \
  -e TRANSCODER_MAX_JOBS=1 \
  archai-lms-transcoder:2.1.0
```

Adjust the scratch volume, memory and CPU quotas to the expected source size and transcoding resolution. The application maximum is 5 GB per source; an allocation of 50 GB or more is a starting point for a 5 GB file, not a guarantee. Test representative worst-case files and leave additional room for rendition outputs, audio, packaging, retries and concurrent jobs. If the temporary filesystem fills, the job fails closed and retries up to three times. Do not set `TRANSCODER_MAX_JOBS` above 1 without measuring the host's free RAM and ephemeral disk. Give the container a scoped R2 key that can read the source and write only into the private media bucket, and a dedicated Supabase server key. Never mount a Docker socket or run this container privileged.

The worker checks the maximum rendition setting from `platform_settings.hls_max_height`, encodes 360/480/720/1080p variants up to the source resolution and Super Admin cap, adds an audio track when one exists, packages encrypted `.m4s` CMAF segments and `init.mp4` files, verifies the HLS and DASH manifests, then records the KID/wrapped key metadata. It never uploads clear intermediate MP4s. Container logs must not be sent to an untrusted multi-tenant logging system because they may contain internal object/job identifiers.

## 3. Deployment and migration order

1. Stop and remove the old unencrypted HLS transcoder. Do not run old and new worker versions concurrently.
2. Apply Supabase migrations in order through `0023_scale_capacity_and_limits.sql` on staging first. Migration `0021` invalidates all old HLS outputs and queues ready source videos for reprocessing. Affected lessons will remain unavailable until encrypted output is ready.
3. Configure the new Axinom credentials on both the website and worker; deploy the website version that enforces DRM; build and start the new worker image.
4. Upload/reprocess a sample with video and audio. Verify Widevine in Chrome/Android, PlayReady where supported, and FairPlay in Safari using a production-like HTTPS site and an enrolled FairPlay certificate. Provider test tools can help validate package/key/license interoperability, but do not publish private manifests to test tools.
5. Run the application's tests and SQL integration checks, then repeat purchase/entitlement revocation tests and confirm that revoked learners receive 403 responses before a new segment URL is signed.

## 4. Cloudflare encrypted-media edge (required in production)

The media-edge Worker removes encrypted segment bytes from the Next.js request path. It verifies a short-lived HMAC token locally, then reads only the exact `hls/<lesson>/<generation>/<rendition>/init.mp4` or `segment_N.m4s` paths from the private R2 bucket. Cache lookup happens only after token validation, and cache keys include the unique transcode generation, not the user's token.

1. Edit `workers/media-edge/wrangler.toml`: set the exact production `APP_ORIGIN`, correct bucket name and a custom domain/route for the Worker.
2. From `workers/media-edge`, deploy with Wrangler. Configure `PLAYBACK_HMAC_SECRET` using `npx wrangler secret put PLAYBACK_HMAC_SECRET`; use the exact same high-entropy value as the LMS server environment. Never place it in `[vars]` or source control.
3. Set `MEDIA_EDGE_BASE_URL=https://media.your-domain.example` in the LMS host environment, redeploy, and verify `OPTIONS` CORS plus a real encrypted playback in Chrome and Safari.
4. In production the LMS refuses playback if `MEDIA_EDGE_BASE_URL` is absent. Do not remove this gate to make playback appear to work; configure the edge instead.
5. Cache contains encrypted immutable CMAF objects only. Keep manifests private/no-store and do not enable public bucket access. R2 lifecycle rules must not expire active output generations.

The token lifetime is capped at 120 seconds. This reduces replay exposure while avoiding a database query for every segment; it also means server-side entitlement revocation has a maximum short propagation window for already issued edge tokens.

## 5. R2 and application requirements

- Keep `R2_BUCKET` private. Do not expose the S3 API endpoint as a public website URL. Never configure browser GET access on the private bucket; the media-edge Worker reads encrypted CMAF objects through its R2 binding only after verifying a short-lived HMAC token.
- Keep the public image bucket separate (`R2_COVERS_BUCKET`). Restrict CORS to exact application origins and only required methods.
- The HLS/DASH master and rendition manifests are served by the LMS after an entitlement/session check. Only encrypted CMAF init/segment paths are rewritten to the Cloudflare media-edge. The edge checks HMAC tokens before cache lookup and never exposes the private R2 bucket.
- The browser sends `X-AxDRM-Message` only to configured license servers and `Authorization: Bearer` only to the configured media-edge segment host. Neither token contains the clear content key.
- Shaka Player is bundled from the pinned npm dependency, not downloaded as a runtime CDN script. Review player updates and generate an SBOM as part of release engineering.

## 6. Protection limits and production checklist

Multi-DRM encryption protects the media bitstream and requires a supported browser CDM and a valid license; it does not make OS-level screen recording or external cameras impossible. HDCP/output restrictions and device security levels depend on provider policies and client/CDM support. Before production, review Axinom's license policies, communication-key rotation, direct-key wrapping, FairPlay certification, privacy/retention for playback telemetry, R2 cost/egress, subscription and payout financial workflows, backup/restore, and incident response. Do not claim DRM is enabled until at least one real video completes packaging and successful license playback for every targeted browser family.
