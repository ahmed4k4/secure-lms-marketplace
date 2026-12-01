#!/usr/bin/env node
// Re-queues videos that are failed or waiting WITHOUT an open job, so the running transcoder picks them up.
//   node scripts/video-requeue.mjs            -> all affected videos
//   node scripts/video-requeue.mjs <lessonId> -> one lesson
//   node scripts/video-requeue.mjs --force    -> ALSO re-encode videos that are already playable (e.g. after an encoder quality upgrade);
//                                                 NOTE: the worker closes the playback gate while a video is re-processed (it replaces the DRM keys),
//                                                 so those lessons answer "being converted" until the new encode finishes.
import fs from 'node:fs';
import { randomUUID } from 'node:crypto';

function loadEnv(file) {
  const out = {};
  if (!fs.existsSync(file)) return out;
  for (const raw of fs.readFileSync(file, 'utf8').replace(/^\uFEFF/, '').split(/\r?\n/)) {
    const m = raw.match(/^\s*([A-Za-z_][A-Za-z0-9_]*)\s*=\s*(.*)$/);
    if (!m) continue;
    let v = m[2].trim();
    if (/^["']/.test(v)) { const q = v[0]; const end = v.indexOf(q, 1); v = end > 0 ? v.slice(1, end) : v.slice(1); } else v = v.replace(/\s+#.*$/, '').trim();
    out[m[1]] = v;
  }
  return out;
}
const env = { ...loadEnv('.env'), ...loadEnv('.env.local'), ...process.env };
const base = (env.NEXT_PUBLIC_SUPABASE_URL ?? '').replace(/\/+$/, '');
if (!base || !env.SUPABASE_SERVICE_ROLE_KEY) { console.error('NEXT_PUBLIC_SUPABASE_URL / SUPABASE_SERVICE_ROLE_KEY missing in .env.local'); process.exit(1); }
const H = { apikey: env.SUPABASE_SERVICE_ROLE_KEY, authorization: `Bearer ${env.SUPABASE_SERVICE_ROLE_KEY}`, 'content-type': 'application/json', prefer: 'return=minimal' };
async function api(method, path, body) {
  const r = await fetch(`${base}/rest/v1/${path}`, { method, headers: H, body: body ? JSON.stringify(body) : undefined });
  const text = await r.text();
  if (!r.ok) throw new Error(`${method} ${path.split('?')[0]} -> ${r.status} ${text.slice(0, 200)}`);
  return text ? JSON.parse(text) : null;
}
const force = process.argv.includes('--force');
const only = process.argv.slice(2).find((a) => /^[0-9a-f-]{36}$/i.test(a));
const filter = only ? `&lesson_id=eq.${encodeURIComponent(only)}` : '';
const videos = await api('GET', `lesson_videos?select=lesson_id,object_key,status,processing_status,processing_error&status=eq.ready${force ? '' : '&processing_status=in.(queued,failed,processing)'}${filter}`);
if (!videos.length) { console.log('No videos need re-queueing.'); process.exit(0); }
const jobs = await api('GET', 'video_transcode_jobs?select=lesson_id,status,created_at,heartbeat_at&status=in.(queued,processing)');
let count = 0;
for (const v of videos) {
  const open = jobs.filter((j) => j.lesson_id === v.lesson_id);
  const liveProcessing = open.some((j) => j.status === 'processing' && j.heartbeat_at && Date.now() - Date.parse(j.heartbeat_at) < 3 * 60000);
  if (liveProcessing) { console.log(`skip ${v.lesson_id}: a worker is processing it right now`); continue; }
  if (v.processing_status === 'queued' && open.some((j) => j.status === 'queued')) { console.log(`skip ${v.lesson_id}: already queued (the transcoder will take it)`); continue; }
  if (v.processing_error) console.log(`previous error for ${v.lesson_id}: ${String(v.processing_error).slice(0, 220)}`);
  await api('PATCH', `video_transcode_jobs?lesson_id=eq.${v.lesson_id}&status=in.(queued,processing)`, { status: 'failed', finished_at: new Date().toISOString(), heartbeat_at: null, last_error: 'Superseded by a manual re-queue.' });
  await api('POST', 'video_transcode_jobs', { lesson_id: v.lesson_id, source_key: v.object_key, output_prefix: `hls/${v.lesson_id}/${randomUUID()}` });
  if (!(force && v.processing_status === 'ready')) await api('PATCH', `lesson_videos?lesson_id=eq.${v.lesson_id}`, { processing_status: 'queued', processing_error: null });
  console.log(`queued ${v.lesson_id}`);
  count++;
}
console.log(count ? `\nDone: ${count} video(s) queued. Watch: docker logs -f archai-lms-transcoder` : '\nNothing queued.');
