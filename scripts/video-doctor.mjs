#!/usr/bin/env node
// Diagnoses why uploaded videos stay "being converted". Run from the project root:  node scripts/video-doctor.mjs
// Reads .env.local (or .env). Read-only: it never changes data and never prints secrets.
import fs from 'node:fs';
import { execFileSync } from 'node:child_process';

function loadEnv(file) {
  const out = {};
  if (!fs.existsSync(file)) return out;
  for (const raw of fs.readFileSync(file, 'utf8').replace(/^\uFEFF/, '').split(/\r?\n/)) {
    const m = raw.match(/^\s*([A-Za-z_][A-Za-z0-9_]*)\s*=\s*(.*)$/);
    if (!m) continue;
    let v = m[2].trim();
    if (/^["']/.test(v)) { const q = v[0]; const end = v.indexOf(q, 1); v = end > 0 ? v.slice(1, end) : v.slice(1); }
    else v = v.replace(/\s+#.*$/, '').trim();
    out[m[1]] = v;
  }
  return out;
}
const env = { ...loadEnv('.env'), ...loadEnv('.env.local'), ...process.env };
let problems = 0;
const ok = (m) => console.log(`  OK    ${m}`);
const warn = (m) => console.log(`  WARN  ${m}`);
const bad = (m) => { problems++; console.log(`  FAIL  ${m}`); };
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const ago = (iso) => (iso ? `${Math.round((Date.now() - Date.parse(iso)) / 60000)} min ago` : 'never');

console.log('\n1) Environment');
for (const k of ['NEXT_PUBLIC_SUPABASE_URL', 'SUPABASE_SERVICE_ROLE_KEY', 'R2_ACCOUNT_ID', 'R2_ACCESS_KEY_ID', 'R2_SECRET_ACCESS_KEY', 'R2_BUCKET', 'PLAYBACK_HMAC_SECRET']) {
  env[k] ? ok(`${k} is set`) : bad(`${k} is missing`);
}
if (env.PLAYBACK_HMAC_SECRET && env.PLAYBACK_HMAC_SECRET.length < 32) bad('PLAYBACK_HMAC_SECRET must be at least 32 characters');
if (!UUID.test(env.AXINOM_COMMUNICATION_KEY_ID ?? '')) bad('AXINOM_COMMUNICATION_KEY_ID is missing or not a UUID (placeholder?)'); else ok('AXINOM_COMMUNICATION_KEY_ID looks valid');
try {
  const key = Buffer.from(env.AXINOM_COMMUNICATION_KEY_BASE64 ?? '', 'base64');
  key.length === 32 ? ok('AXINOM_COMMUNICATION_KEY_BASE64 decodes to 32 bytes') : bad(`AXINOM_COMMUNICATION_KEY_BASE64 decodes to ${key.length} bytes (must be 32)`);
} catch { bad('AXINOM_COMMUNICATION_KEY_BASE64 is not valid base64'); }
if (/YOUR-HTTPS-DOMAIN|example\.com/i.test(env.AXINOM_FAIRPLAY_CERTIFICATE_URL ?? 'YOUR-HTTPS-DOMAIN')) warn('AXINOM_FAIRPLAY_CERTIFICATE_URL is a placeholder: videos will NOT play on iPhone/Safari until a real FairPlay certificate is set');
if (!env.MEDIA_EDGE_BASE_URL) warn('MEDIA_EDGE_BASE_URL is not set: fine for local development, REQUIRED in production');
if (!env.NEXT_PUBLIC_SITE_URL && env.NEXT_PUBLIC_APP_URL) warn('NEXT_PUBLIC_APP_URL is used as the site URL (preferred name: NEXT_PUBLIC_SITE_URL)');
if (problems && !env.NEXT_PUBLIC_SUPABASE_URL) process.exit(1);

console.log('\n2) Database and queue');
const base = (env.NEXT_PUBLIC_SUPABASE_URL ?? '').replace(/\/+$/, '');
const H = { apikey: env.SUPABASE_SERVICE_ROLE_KEY, authorization: `Bearer ${env.SUPABASE_SERVICE_ROLE_KEY}` };
async function rest(path) {
  const r = await fetch(`${base}/rest/v1/${path}`, { headers: H });
  const body = await r.text();
  if (!r.ok) throw new Error(`${r.status} ${body.slice(0, 160)}`);
  return JSON.parse(body);
}
let pending = [], jobs = [];
try {
  const videos = await rest('lesson_videos?select=lesson_id,object_key,status,processing_status,processing_error,stream_manifest_key,dash_manifest_key,drm_protected&order=created_at.desc&limit=50');
  ok(`lesson_videos readable (${videos.length} row(s))`);
  pending = videos.filter((v) => v.status === 'ready' && v.processing_status !== 'ready');
  const ready = videos.filter((v) => v.processing_status === 'ready');
  console.log(`        ready for playback: ${ready.length}, waiting/failed: ${pending.length}`);
  for (const v of ready) if (!v.stream_manifest_key || !v.dash_manifest_key || v.drm_protected === false) bad(`lesson ${v.lesson_id}: marked ready but not DRM-protected/missing manifests (re-queue it from the lesson page)`);
} catch (e) {
  bad(`cannot read lesson_videos: ${e.message}`);
  console.log('        -> Supabase migrations through 0023 are probably not applied, or the service-role key / URL is wrong.');
}
try {
  jobs = await rest('video_transcode_jobs?select=lesson_id,status,attempts,last_error,created_at,started_at,heartbeat_at&order=created_at.desc&limit=20');
  ok(`video_transcode_jobs readable (${jobs.length} job(s))`);
} catch (e) {
  bad(`cannot read video_transcode_jobs: ${e.message}`);
  console.log('        -> apply supabase/migrations 0018, 0021 and 0023 in the Supabase SQL editor (in order).');
}
for (const j of jobs.slice(0, 8)) {
  const hb = j.heartbeat_at ? ago(j.heartbeat_at) : 'never';
  console.log(`        job ${String(j.lesson_id).slice(0, 8)}…  status=${j.status}  attempts=${j.attempts}  created ${ago(j.created_at)}  heartbeat ${hb}${j.last_error ? `\n          last_error: ${String(j.last_error).slice(0, 200)}` : ''}`);
}
try {
  await rest('lesson_videos?select=drm_scheme&limit=1');
  await rest('access_codes?select=id&limit=1');
  await rest('lesson_markers?select=id&limit=1');
  ok('migration 0024 (access codes, chapters, essays, quiz gating) is applied');
} catch (e) {
  bad(`migration 0024 is NOT applied (${e.message.slice(0, 90)}). Run supabase/migrations/0024_platform_features.sql in the Supabase SQL editor.`);
}
const openLessons = new Set(jobs.filter((j) => j.status === 'queued' || j.status === 'processing').map((j) => j.lesson_id));
for (const v of pending) {
  if (v.processing_error) console.log(`        lesson ${String(v.lesson_id).slice(0, 8)}… error: ${String(v.processing_error).slice(0, 220)}`);
  if (!openLessons.has(v.lesson_id)) bad(`lesson ${String(v.lesson_id).slice(0, 8)}… has NO job waiting (its last attempt ${v.processing_status}). A running transcoder will not touch it. Fix: npm run video:requeue`);
}
const queued = jobs.filter((j) => j.status === 'queued');
const running = jobs.filter((j) => j.status === 'processing');
const failed = jobs.filter((j) => j.status === 'failed');
if (queued.some((j) => Date.now() - Date.parse(j.created_at) > 5 * 60000 && !j.attempts)) bad('Jobs have been queued for 5+ minutes and never started: THE TRANSCODER IS NOT RUNNING (or cannot reach Supabase).');
if (running.some((j) => j.heartbeat_at && Date.now() - Date.parse(j.heartbeat_at) > 3 * 60000)) bad('A job is "processing" but its heartbeat is stale: the transcoder crashed or was stopped mid-job.');
if (failed.length) warn(`${failed.length} failed job(s): read last_error above (R2 access, Axinom key, or unsupported source video are the usual causes).`);

console.log('\n3) Storage (R2)');
try {
  const { S3Client, HeadObjectCommand, HeadBucketCommand } = await import('@aws-sdk/client-s3');
  const s3 = new S3Client({ region: 'auto', endpoint: `https://${env.R2_ACCOUNT_ID}.r2.cloudflarestorage.com`, credentials: { accessKeyId: env.R2_ACCESS_KEY_ID, secretAccessKey: env.R2_SECRET_ACCESS_KEY }, forcePathStyle: true });
  await s3.send(new HeadBucketCommand({ Bucket: env.R2_BUCKET }));
  ok(`bucket "${env.R2_BUCKET}" is reachable with these credentials`);
  for (const v of pending.slice(0, 5)) {
    try { const h = await s3.send(new HeadObjectCommand({ Bucket: env.R2_BUCKET, Key: v.object_key })); ok(`source file exists for lesson ${String(v.lesson_id).slice(0, 8)}… (${Math.round((h.ContentLength ?? 0) / 1048576)} MB)`); }
    catch { bad(`source file is MISSING in R2 for lesson ${String(v.lesson_id).slice(0, 8)}… (upload did not complete: re-upload the video)`); }
  }
} catch (e) { bad(`R2 check failed: ${String(e.name ?? e.message).slice(0, 120)} (wrong account id/keys/bucket, or key has no access)`); }

console.log('\n4) Transcoder container');
try {
  const out = execFileSync('docker', ['ps', '--filter', 'name=archai-lms-transcoder', '--format', '{{.Names}}  {{.Status}}'], { encoding: 'utf8', timeout: 8000 }).trim();
  /restarting/i.test(out) ? bad(`container is crash-looping (${out}). Read why: docker logs --tail 40 archai-lms-transcoder`) : out ? ok(`running: ${out}`) : bad('container "archai-lms-transcoder" is NOT running on this machine. Start it: powershell -ExecutionPolicy Bypass -File scripts/transcoder-up.ps1');
} catch { warn('Docker is not available from this shell (install Docker Desktop, or run this check on the server that hosts the transcoder).'); }

console.log(problems ? `\nResult: ${problems} problem(s) found. Fix the FAIL lines above, then press "Retry processing" on the lesson page.\n` : '\nResult: no blocking problem found.\n');
process.exit(problems ? 1 : 0);
