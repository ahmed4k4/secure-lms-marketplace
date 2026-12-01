# Playback troubleshooting (garbled / pixelated / random colours, stutter)

The encrypted output is verified: decrypting a packaged stream with the correct key is bit-identical to the unencrypted encode (PSNR = inf).
Garbled blocks, green bands and random colours with a working audio track are, per the Shaka Player maintainers, a **decoder failure on the viewing device**, not a licensing problem.

Do these in the SAME Chrome, in order:
1. Settings > System > turn OFF "Use graphics acceleration when available" > restart Chrome > reload the lesson.
2. `chrome://gpu`: "Video Decode" should say Hardware accelerated; update the GPU driver. Software rendering (SwiftShader) is slow.
3. While the video plays open `chrome://media-internals`, select the player and read any decoder/`PIPELINE_ERROR_*` message.
4. Compare with a known-good Widevine test stream (e.g. the Shaka Player demo, "Angel One (multicodec, multilingual, Widevine)"). If that is garbled too, the problem is the device/browser, not this platform.
5. Try Microsoft Edge, and a fixed lower quality (settings > Quality).
6. In the player: settings > "Playback stats" (watch Corrupted/Dropped frames and Buffer ahead) and "Copy diagnostics report"; send the report to support.

Re-encoding existing videos: `npm run video:reencode`. The lesson answers "being converted" until the new encode is ready (the worker closes the playback gate while it replaces the DRM keys). Check the worker log line `encoder 2.1.15 ...` to confirm the new settings were used.
