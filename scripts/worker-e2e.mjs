#!/usr/bin/env node
// End-to-end test of the REAL transcoder worker against in-memory fakes of Cloudflare R2 and Supabase.
// Needs ffmpeg, ffprobe and Shaka Packager on PATH (skips with exit 0 when they are missing).
//   node scripts/worker-e2e.mjs [cenc|cbcs]      (default: both)
import http from 'node:http';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawn, spawnSync } from 'node:child_process';
import { createDecipheriv, randomBytes, randomUUID } from 'node:crypto';

const have = (bin, arg = '-version') => spawnSync(bin, [arg], { stdio: 'ignore' }).status === 0 || spawnSync(bin, ['--version'], { stdio: 'ignore' }).status === 0;
if (!have('ffmpeg') || !have('ffprobe') || !have('packager')) { console.log('worker-e2e: ffmpeg/ffprobe/packager not on PATH, skipped.'); process.exit(0); }

const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'worker-e2e-'));
const root = path.dirname(new URL(import.meta.url).pathname.replace(/^\/([A-Za-z]:)/, '$1'));
const workerDir = path.join(root, '..', 'workers', 'transcoder');
for (const f of ['transcode.mjs', 'renditions.mjs']) fs.copyFileSync(path.join(workerDir, f), path.join(tmp, f));
fs.symlinkSync(path.join(root, '..', 'node_modules'), path.join(tmp, 'node_modules'), 'junction');
const worker = fs.readFileSync(path.join(tmp, 'transcode.mjs'), 'utf8').replace(/endpoint: `https:\/\/\$\{env\.R2_ACCOUNT_ID\}\.r2\.cloudflarestorage\.com`/, "endpoint: 'http://127.0.0.1:19000'");
if (!worker.includes('127.0.0.1:19000')) { console.error('worker-e2e: could not point the worker at the fake storage (endpoint line changed).'); process.exit(1); }
fs.writeFileSync(path.join(tmp, 'transcode.mjs'), worker);

const source = path.join(tmp, 'source.mp4');
const gen = spawnSync('ffmpeg', ['-hide_banner', '-loglevel', 'error', '-y', '-f', 'lavfi', '-i', 'testsrc2=size=1920x1080:rate=25', '-f', 'lavfi', '-i', 'sine=frequency=330', '-t', '10', '-c:v', 'libx264', '-preset', 'veryfast', '-pix_fmt', 'yuv420p', '-c:a', 'aac', source]);
if (gen.status !== 0) { console.error('worker-e2e: cannot create the test video'); process.exit(1); }

const LESSON = '488dd20d-7cdc-4f23-83b5-0b815a3a5d73';
const SRC_KEY = `videos/${LESSON}/source.mp4`;
const comId = randomUUID();
const comKey = randomBytes(32);
const failures = [];
const check = (ok, msg) => { console.log(`  ${ok ? 'OK  ' : 'FAIL'} ${msg}`); if (!ok) failures.push(msg); };

async function runScheme(scheme) {
  console.log(`\n== ${scheme} ==`);
  const store = new Map([[`b/${SRC_KEY}`, fs.readFileSync(source)]]);
  const calls = [];
  let claimed = false;
  const job = { id: 'job-1', lesson_id: LESSON, source_key: SRC_KEY, output_prefix: `hls/${LESSON}/run1`, attempts: 1 };
  const s3 = http.createServer((req, res) => {
    const key = decodeURIComponent(req.url.split('?')[0].slice(1));
    if (req.method === 'PUT') { const c = []; req.on('data', (d) => c.push(d)); req.on('end', () => { store.set(key, Buffer.concat(c)); res.writeHead(200, { ETag: '"x"' }); res.end(); }); return; }
    const obj = store.get(key);
    if (!obj) { res.writeHead(404); return res.end('<Error><Code>NoSuchKey</Code></Error>'); }
    res.writeHead(200, { 'Content-Length': obj.length, ETag: '"x"' }); if (req.method === 'HEAD') return res.end(); res.end(obj);
  }).listen(19000);
  const db = http.createServer((req, res) => {
    const u = new URL(req.url, 'http://x'); const c = []; req.on('data', (d) => c.push(d));
    req.on('end', () => {
      const body = c.length ? JSON.parse(Buffer.concat(c).toString() || 'null') : null;
      const send = (code, data) => { res.writeHead(code, { 'content-type': 'application/json', 'content-range': '0-0/1' }); res.end(JSON.stringify(data)); };
      if (u.pathname.endsWith('/rpc/claim_video_transcode_job')) { if (claimed) return send(200, null); claimed = true; return send(200, job); }
      const m = u.pathname.match(/^\/rest\/v1\/(\w+)/);
      if (m && (req.method === 'PATCH' || req.method === 'POST')) { calls.push({ table: m[1], body }); const row = { lesson_id: LESSON, id: job.id }; return send(200, (req.headers.accept || '').includes('vnd.pgrst.object') ? row : [row]); }
      send(200, []);
    });
  }).listen(15432);

  const child = spawn(process.execPath, ['transcode.mjs'], { cwd: tmp, env: { ...process.env, NEXT_PUBLIC_SUPABASE_URL: 'http://127.0.0.1:15432', SUPABASE_SERVICE_ROLE_KEY: 'svc', R2_ACCOUNT_ID: 'a', R2_ACCESS_KEY_ID: 'k', R2_SECRET_ACCESS_KEY: 's', R2_BUCKET: 'b',
    AXINOM_COMMUNICATION_KEY_ID: comId, AXINOM_COMMUNICATION_KEY_BASE64: comKey.toString('base64'), DRM_PROTECTION_SCHEME: scheme, TRANSCODER_POLL_MS: '300', FFMPEG_PRESET: 'ultrafast',
    AWS_REQUEST_CHECKSUM_CALCULATION: 'WHEN_REQUIRED', AWS_RESPONSE_CHECKSUM_VALIDATION: 'WHEN_REQUIRED' }, stdio: ['ignore', 'pipe', 'pipe'] });
  let log = ''; child.stdout.on('data', (d) => (log += d)); child.stderr.on('data', (d) => (log += d));
  const deadline = Date.now() + 240_000;
  while (Date.now() < deadline && !/completed encrypted|failed/i.test(log)) await new Promise((r) => setTimeout(r, 500));
  child.kill();
  s3.close(); db.close();

  check(/completed encrypted/.test(log), 'worker finished the job');
  if (!/completed encrypted/.test(log)) { console.log(log.slice(-800)); return; }
  const keys = [...store.keys()].filter((k) => k.startsWith('b/hls/'));
  check(keys.length > 20 && keys.every((k) => /(\.mpd|\.m3u8|\.m4s|init\.mp4)$/.test(k)), `only packaged files were uploaded (${keys.length} objects, no stray media)`);
  const ready = calls.find((c) => c.table === 'lesson_videos' && c.body?.processing_status === 'ready')?.body;
  check(ready?.drm_scheme === scheme && ready?.drm_protected === true, `database records scheme ${scheme} and protected=true`);
  check(calls.some((c) => c.table === 'lesson_videos' && c.body?.processing_status === 'processing' && c.body.dash_manifest_key === null), 'playback gate is closed while processing');
  const entry = ready?.drm_encrypted_keys?.[0];
  check(Boolean(entry) && !JSON.stringify(ready).match(/"key"\s*:/), 'only the wrapped key is stored (no clear key field)');
  const kid = Buffer.from(entry.id.replaceAll('-', ''), 'hex');
  const d = createDecipheriv('aes-256-cbc', comKey, kid); d.setAutoPadding(false);
  const raw = Buffer.concat([d.update(Buffer.from(entry.encrypted_key, 'base64')), d.final()]);
  check(raw.length === 16, 'the wrapped key unwraps with the communication key');
  const get = (k) => store.get(k);
  const mpd = get(keys.find((k) => k.endsWith('manifest.mpd'))).toString();
  check(mpd.includes(entry.id) && mpd.includes(`value="${scheme}"`) && /edef8ba9/.test(mpd) && /9a04f079/.test(mpd), `manifest carries the same Key ID, scheme ${scheme}, Widevine and PlayReady`);
  check(/<MPD[^>]*type="static"/.test(mpd) && /mediaPresentationDuration="PT[\d.]+S"/.test(mpd) && !/minimumUpdatePeriod/.test(mpd), 'manifest is static (on-demand) with a fixed duration, not live');
  const heights = new Set(keys.map((k) => /\/(\d+p)\//.exec(k)?.[1]).filter(Boolean));
  check(heights.size <= 3 && heights.size >= 1, `at most three renditions were produced (${[...heights].join(', ')})`);
  const rank = (k) => Number(/segment_(\d+)/.exec(k)?.[1] ?? 0);
  const v720 = keys.filter((k) => k.includes('/720p/'));
  const stream = Buffer.concat([get(v720.find((k) => k.endsWith('init.mp4'))), ...v720.filter((k) => k.endsWith('.m4s')).sort((a, b) => rank(a) - rank(b)).map(get)]);
  const encFile = path.join(tmp, `enc-${scheme}.mp4`); fs.writeFileSync(encFile, stream);
  const dec = spawnSync('ffmpeg', ['-hide_banner', '-v', 'error', '-decryption_key', raw.toString('hex'), '-i', encFile, '-an', '-f', 'null', '-'], { encoding: 'utf8' });
  const clear = spawnSync('ffmpeg', ['-hide_banner', '-v', 'error', '-i', encFile, '-an', '-frames:v', '30', '-f', 'null', '-'], { encoding: 'utf8' });
  check(dec.status === 0 && dec.stderr.trim() === '', 'with the key the 720p stream decodes with no errors');
  check(clear.stderr.trim() !== '', 'without the key the stream is unusable');
  if (scheme === 'cbcs') { const pl = get(keys.find((k) => k.endsWith('720p/index.m3u8'))).toString(); check(/skd:\/\/[0-9a-f-]{36}:[0-9a-f]{32}/.test(pl), 'HLS carries the FairPlay key URI'); }
}

for (const scheme of process.argv[2] ? [process.argv[2]] : ['cenc', 'cbcs']) await runScheme(scheme);
fs.rmSync(tmp, { recursive: true, force: true });
console.log(failures.length ? `\nworker-e2e: ${failures.length} check(s) FAILED` : '\nworker-e2e: all checks passed');
process.exit(failures.length ? 1 : 0);
