import { createClient } from '@supabase/supabase-js';
import { S3Client, GetObjectCommand, HeadObjectCommand, PutObjectCommand } from '@aws-sdk/client-s3';
import { createCipheriv, randomBytes, randomUUID } from 'node:crypto';
import { spawn } from 'node:child_process';
import { createReadStream, createWriteStream } from 'node:fs';
import { mkdtemp, mkdir, readdir, rm, stat, statfs, readFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { pipeline } from 'node:stream/promises';
import { renditionHeights, scaleFilter, SEGMENT_SECONDS, videoRateKbps, targetFrameRate } from './renditions.mjs';

const env = process.env;
const required = ['NEXT_PUBLIC_SUPABASE_URL', 'SUPABASE_SERVICE_ROLE_KEY', 'R2_ACCOUNT_ID', 'R2_ACCESS_KEY_ID', 'R2_SECRET_ACCESS_KEY', 'R2_BUCKET', 'AXINOM_COMMUNICATION_KEY_ID', 'AXINOM_COMMUNICATION_KEY_BASE64'];
for (const name of required) if (!env[name]) throw new Error(`Missing required DRM/worker environment variable ${name}`);
if (!/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(env.AXINOM_COMMUNICATION_KEY_ID)) throw new Error('AXINOM_COMMUNICATION_KEY_ID must be a UUID from the Axinom environment');
const communicationKey = Buffer.from(env.AXINOM_COMMUNICATION_KEY_BASE64, 'base64');
if (communicationKey.length !== 32 || communicationKey.toString('base64').replace(/=+$/, '') !== env.AXINOM_COMMUNICATION_KEY_BASE64.replace(/=+$/, '')) throw new Error('AXINOM_COMMUNICATION_KEY_BASE64 must decode to exactly 32 bytes');
const supabase = createClient(env.NEXT_PUBLIC_SUPABASE_URL, env.SUPABASE_SERVICE_ROLE_KEY, { auth: { persistSession: false, autoRefreshToken: false } });
const s3 = new S3Client({ region: 'auto', endpoint: `https://${env.R2_ACCOUNT_ID}.r2.cloudflarestorage.com`, forcePathStyle: true, credentials: { accessKeyId: env.R2_ACCESS_KEY_ID, secretAccessKey: env.R2_SECRET_ACCESS_KEY } });
const bucket = env.R2_BUCKET;
const configuredPollMs = Number(env.TRANSCODER_POLL_MS ?? 2500);
const idleMs = Number.isFinite(configuredPollMs) ? Math.max(1000, Math.min(60_000, Math.floor(configuredPollMs))) : 2500;
const configuredJobs = Number(env.TRANSCODER_MAX_JOBS ?? 1);
const maxJobs = Number.isFinite(configuredJobs) ? Math.max(1, Math.min(2, Math.floor(configuredJobs))) : 1;
// Bumped whenever encoding/packaging parameters change; printed per job so logs show which settings produced a video.
const ENCODER_VERSION = '2.2.0';
// 'cenc' (AES-CTR) is the most widely tested Widevine/PlayReady path (Chrome, Edge, Firefox, Android, Windows).
// 'cbcs' is only needed for FairPlay (Safari/iPhone) and requires a registered FairPlay certificate. Set DRM_PROTECTION_SCHEME=cbcs then.
const PROTECTION_SCHEME = env.DRM_PROTECTION_SCHEME === 'cbcs' ? 'cbcs' : 'cenc';
const PRESET = ['ultrafast', 'superfast', 'veryfast', 'faster', 'fast', 'medium'].includes(env.FFMPEG_PRESET) ? env.FFMPEG_PRESET : 'faster';

function run(command, args, timeoutMs = 12 * 60 * 60 * 1000) {
  return new Promise((resolve, reject) => {
    const proc = spawn(command, args, { stdio: ['ignore', 'pipe', 'pipe'], windowsHide: true });
    let out = '';
    let err = '';
    let settled = false;
    const timeout = setTimeout(() => {
      proc.kill('SIGTERM');
      const force = setTimeout(() => proc.kill('SIGKILL'), 10_000);
      force.unref?.();
    }, timeoutMs);
    const finish = (fn, value) => { if (settled) return; settled = true; clearTimeout(timeout); fn(value); };
    proc.stdout.on('data', (chunk) => { if (out.length < 12000) out += chunk.toString(); });
    proc.stderr.on('data', (chunk) => { if (err.length < 20000) err += chunk.toString(); });
    proc.on('error', (error) => finish(reject, error));
    proc.on('close', (code, signal) => code === 0
      ? finish(resolve, out.trim())
      : finish(reject, new Error(`${command} exited ${code ?? signal}: ${err.slice(-4000)}`)));
  });
}

async function downloadObject(key, target, maxBytes) {
  const head = await s3.send(new HeadObjectCommand({ Bucket: bucket, Key: key }));
  if (!Number.isSafeInteger(head.ContentLength) || head.ContentLength <= 0 || head.ContentLength > maxBytes) {
    throw new Error(`Source object size is outside the configured upload limit (${head.ContentLength ?? 'unknown'} bytes).`);
  }
  const free = await statfs(tmpdir());
  const availableBytes = Number(free.bavail) * Number(free.bsize);
  const requiredBytes = Math.max(4 * 1024 * 1024 * 1024, head.ContentLength * 3);
  if (availableBytes < requiredBytes) throw new Error(`Insufficient transcoder scratch space: need at least ${Math.ceil(requiredBytes / (1024 ** 3))} GiB free.`);
  const result = await s3.send(new GetObjectCommand({ Bucket: bucket, Key: key }));
  if (!result.Body) throw new Error(`Source object ${key} has no body`);
  await pipeline(result.Body, createWriteStream(target, { flags: 'wx' }));
}

function wrapContentKey(contentKey, kid) {
  // Axinom Direct Key Model: AES-CBC, no padding; the KID bytes are the wrapping IV.
  const iv = Buffer.from(kid.replaceAll('-', ''), 'hex');
  const cipher = createCipheriv('aes-256-cbc', communicationKey, iv);
  cipher.setAutoPadding(false);
  return Buffer.concat([cipher.update(contentKey), cipher.final()]).toString('base64');
}

function contentType(file) {
  if (file.endsWith('.m3u8')) return 'application/vnd.apple.mpegurl';
  if (file.endsWith('.mpd')) return 'application/dash+xml';
  if (file.endsWith('.m4s')) return 'video/iso.segment';
  if (file.endsWith('.mp4')) return 'video/mp4';
  return 'application/octet-stream';
}

async function uploadTree(dir, prefix, rootDir) {
  const entries = await readdir(dir, { withFileTypes: true });
  for (const entry of entries) {
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) await uploadTree(full, prefix, rootDir);
    else {
      const relative = path.relative(rootDir, full).split(path.sep).join('/');
      if (!/^(?:master\.m3u8|manifest\.mpd|(?:144|240|270|360|480|540|720|1080)p\/(?:index\.m3u8|init\.mp4|segment_\d{1,8}\.m4s)|audio\/(?:index\.m3u8|init\.mp4|segment_\d{1,8}\.m4s))$/.test(relative)) throw new Error(`Unexpected packaged path: ${relative}`);
      const info = await stat(full);
      await s3.send(new PutObjectCommand({ Bucket: bucket, Key: `${prefix}/${relative}`, Body: createReadStream(full), ContentLength: info.size, ContentType: contentType(relative), CacheControl: 'private, no-store, max-age=0', Metadata: { 'media-protection': 'cenc-multidrm' } }));
    }
  }
}

async function transcode(job) {
  const root = await mkdtemp(path.join(tmpdir(), 'archai-drm-'));
  const out = path.join(root, 'packaged');
  const encoded = path.join(root, 'encoded');
  const source = path.join(root, 'source.bin');
  let rawContentKey = null;
  let rawKeyHex = '';
  try {
    // Close the playback gate before a re-processing attempt. Never leave a previous ready
    // manifest usable while a new packaging run is being created or retried.
    const { data: sourceRow, error: sourceStateError } = await supabase.from('lesson_videos').update({
      processing_status: 'processing', stream_manifest_key: null, dash_manifest_key: null,
      drm_protected: false, drm_provider: null, drm_key_ids: [], drm_encrypted_keys: [], drm_key_iv: null,
      processing_error: null, last_processed_at: new Date().toISOString(),
    }).eq('lesson_id', job.lesson_id).eq('object_key', job.source_key).select('lesson_id').maybeSingle();
    if (sourceStateError) throw new Error(`Could not disable previous playback metadata: ${sourceStateError.message}`);
    if (!sourceRow) throw new Error('Transcode source no longer matches the lesson video record.');
    await mkdir(out, { recursive: true });
    await mkdir(encoded, { recursive: true });
    const { data: settingRows, error: settingError } = await supabase.from('platform_settings').select('key,value').in('key', ['hls_max_height', 'max_video_mb', 'max_video_minutes']);
    if (settingError) throw new Error(`Could not read platform video-processing settings: ${settingError.message}`);
    const limits = Object.fromEntries((settingRows ?? []).map((row) => [row.key, Number(row.value)]));
    const maxUploadBytes = Math.max(10, Math.min(5000, Number(limits.max_video_mb ?? 5000))) * 1024 * 1024;
    const maxDurationSeconds = Math.max(1, Math.min(1440, Number(limits.max_video_minutes ?? 240))) * 60;
    console.log(`[job:${job.id}] checking private source and downloading within the configured cap`);
    await downloadObject(job.source_key, source, maxUploadBytes);
    const probe = await run('ffprobe', ['-v', 'error', '-show_entries', 'stream=height,width,codec_type,avg_frame_rate,r_frame_rate:format=duration', '-of', 'json', source], 5 * 60 * 1000);
    const probeData = JSON.parse(probe);
    const videoStream = (probeData.streams ?? []).find((stream) => stream.codec_type === 'video');
    const sourceHeight = Number(videoStream?.height ?? 0);
    const sourceWidth = Number(videoStream?.width ?? 0);
    const durationSeconds = Number(probeData.format?.duration ?? 0);
    if (sourceHeight < 144 || sourceWidth < 144 || sourceHeight > 8640 || sourceWidth > 15360 || !Number.isFinite(durationSeconds) || durationSeconds <= 0) {
      throw new Error('Could not detect a valid video stream, resolution or duration.');
    }
    if (durationSeconds > maxDurationSeconds) throw new Error(`Video duration exceeds the configured ${Math.floor(maxDurationSeconds / 60)} minute limit.`);
    const frameRate = targetFrameRate(videoStream?.avg_frame_rate ?? videoStream?.r_frame_rate);
    const gopFrames = frameRate * SEGMENT_SECONDS;
    const hasAudio = (probeData.streams ?? []).some((stream) => stream.codec_type === 'audio');
    const configuredCap = Number(limits.hls_max_height ?? 1080);
    // Use only paths accepted by uploadTree and by the Cloudflare media-edge.
    // In particular, 150p/300p outputs are not whitelisted; choose 144p/270p instead.
    const variants = renditionHeights(sourceHeight, configuredCap);
    console.log(`[job:${job.id}] encoder ${ENCODER_VERSION}: source ${sourceWidth}x${sourceHeight} -> ${variants.join('p,')}p at ${frameRate}fps cfr, GOP ${gopFrames} frames, CRF 21 (capped), preset ${PRESET}, ${SEGMENT_SECONDS}s segments, ${PROTECTION_SCHEME}`);

    // The raw KID is unique per lesson/job. The raw content key never gets written to disk or the database.
    const kid = randomUUID().toLowerCase();
    const kidHex = kid.replaceAll('-', '');
    rawContentKey = randomBytes(16);
    const keyIv = randomBytes(16);
    const keyIvHex = keyIv.toString('hex');
    const encryptedKey = wrapContentKey(rawContentKey, kid);
    const keyIvBase64 = keyIv.toString('base64');
    rawKeyHex = rawContentKey.toString('hex');

    const descriptors = [];
    const metadataVariants = [];
    for (const height of variants) {
      const name = `${height}p`;
      await mkdir(path.join(out, name), { recursive: true });
      const input = path.join(encoded, `${name}.mp4`);
      const targetVideoRate = videoRateKbps(height);
      await run('ffmpeg', [
        '-hide_banner', '-loglevel', 'error', '-y', '-i', source, '-map', '0:v:0', '-an',
        '-vf', scaleFilter(height), '-r', String(frameRate), '-fps_mode', 'cfr',
        '-c:v', 'libx264', '-preset', PRESET, '-profile:v', 'high', '-pix_fmt', 'yuv420p',
        // Quality-driven (CRF) encoding with a bitrate ceiling: sharper than a fixed average bitrate at the same size.
        '-crf', '21', '-maxrate', `${targetVideoRate}k`, '-bufsize', `${targetVideoRate * 2}k`,
        '-g', String(gopFrames), '-keyint_min', String(gopFrames), '-sc_threshold', '0', '-force_key_frames', `expr:gte(t,n_forced*${SEGMENT_SECONDS})`, '-movflags', '+faststart', input,
      ]);
      descriptors.push(`in=${input},stream=video,init_segment=${path.join(out, name, 'init.mp4')},segment_template=${path.join(out, name, 'segment_$Number$.m4s')},playlist_name=${path.join(out, name, 'index.m3u8')},drm_label=HD`);
      metadataVariants.push({ name, height, bandwidth: targetVideoRate * 1000 + (hasAudio ? 128000 : 0) });
    }
    if (hasAudio) {
      await mkdir(path.join(out, 'audio'), { recursive: true });
      const audioInput = path.join(encoded, 'audio.mp4');
      await run('ffmpeg', ['-hide_banner', '-loglevel', 'error', '-y', '-i', source, '-map', '0:a:0', '-vn', '-c:a', 'aac', '-b:a', '128k', '-ac', '2', '-ar', '48000', '-movflags', '+faststart', audioInput]);
      descriptors.push(`in=${audioInput},stream=audio,init_segment=${path.join(out, 'audio', 'init.mp4')},segment_template=${path.join(out, 'audio', 'segment_$Number$.m4s')},playlist_name=${path.join(out, 'audio', 'index.m3u8')},drm_label=HD`);
    }

    const cbcs = PROTECTION_SCHEME === 'cbcs';
    await run('packager', [
      ...descriptors,
      '--enable_raw_key_encryption',
      // cbcs uses a constant IV (also referenced by the FairPlay key URI); cenc uses random per-sample IVs.
      `--keys=label=HD:key_id=${kidHex}:key=${rawKeyHex}${cbcs ? `:iv=${keyIvHex}` : ''}`,
      `--protection_scheme=${PROTECTION_SCHEME}`,
      `--protection_systems=${cbcs ? 'Widevine,PlayReady,FairPlay' : 'Widevine,PlayReady'}`,
      ...(cbcs ? [`--hls_key_uri=skd://${kid}:${keyIvHex}`] : []),
      `--hls_master_playlist_output=${path.join(out, 'master.m3u8')}`,
      `--mpd_output=${path.join(out, 'manifest.mpd')}`,
      '--clear_lead=0', `--segment_duration=${SEGMENT_SECONDS}`,
      // Without this flag the packager writes a LIVE manifest (type="dynamic", refreshed every 5 s): the player then shows no duration,
      // stalls and re-downloads the manifest constantly. Lessons are on-demand video: write a static manifest with a fixed duration.
      '--generate_static_live_mpd',
    ]);
    // The packager has consumed the raw key. Wipe the in-process buffers immediately.
    rawContentKey.fill(0);
    rawContentKey = null;
    rawKeyHex = '';

    const master = await readFile(path.join(out, 'master.m3u8'), 'utf8');
    const mpd = await readFile(path.join(out, 'manifest.mpd'), 'utf8');
    if (!master.startsWith('#EXTM3U') || !mpd.includes('<MPD') || !/ContentProtection/i.test(mpd) || !/default_KID=["'][0-9a-f-]+["']/i.test(mpd)) throw new Error('Packager did not produce a protected DASH manifest.');
    if (!master.includes('#EXT-X-STREAM-INF')) throw new Error('Packager did not produce HLS renditions.');
    // On-demand lesson: the DASH manifest must be static with a fixed duration (a live/dynamic manifest breaks seeking, duration and buffering).
    if (!/<MPD[^>]*\btype="static"/.test(mpd) || !/mediaPresentationDuration="[^"]+"/.test(mpd) || /minimumUpdatePeriod=/.test(mpd)) throw new Error('Packager produced a live (dynamic) manifest instead of a static one.');
    for (const v of metadataVariants) {
      const playlist = await readFile(path.join(out, v.name, 'index.m3u8'), 'utf8');
      if (!playlist.startsWith('#EXTM3U') || !playlist.includes('#EXT-X-KEY') || /METHOD=NONE/i.test(playlist) || (cbcs && !playlist.includes(`skd://${kid}:${keyIvHex}`))) throw new Error(`Encrypted HLS validation failed for ${v.name}.`);
    }
    if (hasAudio) {
      const playlist = await readFile(path.join(out, 'audio', 'index.m3u8'), 'utf8');
      if (!playlist.includes('#EXT-X-KEY') || /METHOD=NONE/i.test(playlist) || (cbcs && !playlist.includes(`skd://${kid}:${keyIvHex}`))) throw new Error('Encrypted HLS audio validation failed.');
    }
    for (const v of metadataVariants) {
      const folder = path.join(out, v.name);
      const files = await readdir(folder);
      if (!files.includes('init.mp4') || !files.some((file) => /^segment_\d{1,8}\.m4s$/.test(file))) throw new Error(`Packaged rendition ${v.name} is incomplete.`);
    }
    await uploadTree(out, job.output_prefix, out);
    const now = new Date().toISOString();
    const manifestKey = `${job.output_prefix}/master.m3u8`;
    const dashKey = `${job.output_prefix}/manifest.mpd`;
    const readyUpdate = {
      processing_status: 'ready', stream_manifest_key: manifestKey, dash_manifest_key: dashKey,
      drm_protected: true, drm_provider: 'axinom', drm_key_ids: [kid], drm_encrypted_keys: [{ id: kid, encrypted_key: encryptedKey, iv: keyIvBase64 }], drm_key_iv: keyIvHex,
      duration_seconds: Math.round(durationSeconds), processing_error: null, last_processed_at: now,
    };
    let { data: updatedVideo, error: videoError } = await supabase.from('lesson_videos').update({ ...readyUpdate, drm_scheme: PROTECTION_SCHEME }).eq('lesson_id', job.lesson_id).eq('object_key', job.source_key).select('lesson_id').maybeSingle();
    if (videoError && /drm_scheme/i.test(videoError.message)) {
      // Migration 0024 not applied yet: keep working, but apply it so Safari users get a clear message.
      ({ data: updatedVideo, error: videoError } = await supabase.from('lesson_videos').update(readyUpdate).eq('lesson_id', job.lesson_id).eq('object_key', job.source_key).select('lesson_id').maybeSingle());
    }
    if (videoError) throw new Error(`Could not update protected lesson video status: ${videoError.message}`);
    if (!updatedVideo) throw new Error('Lesson video changed while this transcode job was running.');
    const { error: lessonDurationError } = await supabase.from('lessons').update({ duration_seconds: Math.round(durationSeconds) }).eq('id', job.lesson_id);
    if (lessonDurationError) throw new Error(`Could not save verified video duration: ${lessonDurationError.message}`);
    const { error: jobError } = await supabase.from('video_transcode_jobs').update({ status: 'completed', finished_at: now, heartbeat_at: null, last_error: null }).eq('id', job.id);
    if (jobError) throw new Error(`Could not complete transcode job: ${jobError.message}`);
    console.log(`[job:${job.id}] completed encrypted; renditions=${metadataVariants.map((v) => v.name).join(',')}; kid=${kid}`);
  } finally {
    // Clear source, clear encodes, raw key and IV promptly; no clear media is uploaded to R2.
    if (rawContentKey) rawContentKey.fill(0);
    rawKeyHex = '';
    await rm(root, { recursive: true, force: true });
  }
}

async function handleJob(job) {
  const heartbeat = setInterval(() => {
    void supabase.from('video_transcode_jobs').update({ heartbeat_at: new Date().toISOString() }).eq('id', job.id).eq('status', 'processing')
      .then(({ error }) => { if (error) console.error(`[job:${job.id}] heartbeat update failed: ${error.message}`); });
  }, 30_000);
  try {
    await transcode(job);
  } catch (error) {
    const message = String(error?.message ?? error).slice(0, 3000);
    console.error(`[job:${job.id}] ${message}`);
    const terminal = Number(job.attempts ?? 1) >= 3;
    const now = new Date().toISOString();
    const { error: jobUpdateError } = await supabase.from('video_transcode_jobs').update({ status: terminal ? 'failed' : 'queued', heartbeat_at: null, last_error: message, ...(terminal ? { finished_at: now } : {}) }).eq('id', job.id);
    if (jobUpdateError) console.error(`[job:${job.id}] could not update retry state: ${jobUpdateError.message}`);
    const { error: videoUpdateError } = await supabase.from('lesson_videos').update({
      processing_status: terminal ? 'failed' : 'queued', stream_manifest_key: null, dash_manifest_key: null,
      drm_protected: false, drm_provider: null, drm_key_ids: [], drm_encrypted_keys: [], drm_key_iv: null,
      processing_error: message, last_processed_at: now,
    }).eq('lesson_id', job.lesson_id).eq('object_key', job.source_key);
    if (videoUpdateError) console.error(`[job:${job.id}] could not disable playback after failure: ${videoUpdateError.message}`);
  } finally {
    clearInterval(heartbeat);
  }
}

console.log(`[archai-transcoder] encoder ${ENCODER_VERSION}; Multi-DRM raw-key worker started; polling every ${idleMs}ms, max jobs ${maxJobs}`);
while (true) {
  const claimed = [];
  for (let i = 0; i < maxJobs; i++) {
    const { data, error } = await supabase.rpc('claim_video_transcode_job');
    if (error) { console.error('[worker] queue claim failed:', error.message); break; }
    const job = Array.isArray(data) ? data[0] : data;
    if (!job) break;
    claimed.push(job);
  }
  if (claimed.length) await Promise.all(claimed.map(handleJob));
  else await new Promise((resolve) => setTimeout(resolve, idleMs));
}
