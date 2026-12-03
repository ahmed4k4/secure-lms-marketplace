# What was verified for video protection (and what was not)

Verified automatically (`npm run test:worker-e2e`, `tests/unit/hls-manifests.test.ts`, `tests/db/*`):
- The real transcoder worker, run against fake R2 + Supabase, processes a 1080p source, closes the playback gate while working, uploads only packaged files, stores only the WRAPPED key, and records the scheme. Both `cenc` (default) and `cbcs`.
- The stored wrapped key unwraps with the Axinom communication key (AES-256-CBC, Key ID as IV) and the stream then decodes with no errors; without the key it is unusable. The decrypted picture is bit-identical to the unencrypted encode.
- The app accepts the worker's real manifests: DASH Key ID matching, Widevine + PlayReady present, every URL routed through the authorised endpoint; clear or foreign-key manifests are rejected. FairPlay HLS (cbcs) is accepted; CENC HLS is refused.
- Widevine/PlayReady license tokens accepted by Axinom (probe), R2 CORS, and Shaka configuration against Shaka 5.3.4.
- Bugs found and fixed this way: the packager's LIVE (dynamic) manifests (no duration, endless manifest reloads, stalls), odd-width 480p renditions (all 16:9 videos failed), static vs instance `isBrowserSupported` (player never started), the packager's comment line (`## Generated with https://...`) which made EVERY HLS playlist fail validation (FairPlay could never have worked), and a Server Actions export error.

NOT verifiable in this environment (needs real devices): the Widevine/PlayReady license exchange in your Chrome, the GPU decoder on your machine, FairPlay on Safari/iPhone (no certificate configured), and load capacity.
If a picture is still garbled after re-encoding with CENC, see `docs/PLAYBACK_TROUBLESHOOTING.md` (graphics acceleration, chrome://gpu, the player's "Copy diagnostics report").
