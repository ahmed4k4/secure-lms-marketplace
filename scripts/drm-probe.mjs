#!/usr/bin/env node
// Finds WHY "could not obtain a valid DRM license". Read-only. Run from the project root:
//   node scripts/drm-probe.mjs [lessonId]
import fs from 'node:fs';
import { createHmac, createDecipheriv } from 'node:crypto';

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
let problems = 0;
const ok = (m) => console.log(`  OK    ${m}`);
const warn = (m) => console.log(`  WARN  ${m}`);
const bad = (m) => { problems++; console.log(`  FAIL  ${m}`); };
const b64u = (b) => Buffer.from(b).toString('base64').replace(/=/g, '').replace(/\+/g, '-').replace(/\//g, '_');

const comId = (env.AXINOM_COMMUNICATION_KEY_ID ?? '').trim();
const comKey = Buffer.from((env.AXINOM_COMMUNICATION_KEY_BASE64 ?? '').trim(), 'base64');
if (!/^[0-9a-f-]{36}$/i.test(comId) || comKey.length !== 32) { bad('Axinom communication key id/key are missing or malformed'); process.exit(1); }
const urls = {
  Widevine: env.AXINOM_LICENSE_WIDEVINE_URL || 'https://drm-widevine-licensing.axprod.net/AcquireLicense',
  PlayReady: env.AXINOM_LICENSE_PLAYREADY_URL || 'https://drm-playready-licensing.axprod.net/AcquireLicense',
};
const origin = (env.NEXT_PUBLIC_SITE_URL || env.NEXT_PUBLIC_APP_URL || 'http://localhost:3000').replace(/\/+$/, '');

function makeToken(keys, tamper = false) {
  const now = Date.now();
  const payload = { version: 1, com_key_id: comId, begin_date: new Date(now - 10000).toISOString(), expiration_date: new Date(now + 300000).toISOString(),
    message: { type: 'entitlement_message', version: 2, license: { duration: 14400, allow_persistence: false }, content_keys_source: { inline: keys.map(({ id, encrypted_key }) => ({ id, encrypted_key })) } } };
  const signed = `${b64u(JSON.stringify({ alg: 'HS256', typ: 'JWT' }))}.${b64u(JSON.stringify(payload))}`;
  const sig = createHmac('sha256', tamper ? Buffer.alloc(32, 7) : comKey).update(signed).digest();
  return `${signed}.${b64u(sig)}`;
}

console.log('\n1) Stored keys');
const base = (env.NEXT_PUBLIC_SUPABASE_URL ?? '').replace(/\/+$/, '');
const H = { apikey: env.SUPABASE_SERVICE_ROLE_KEY, authorization: `Bearer ${env.SUPABASE_SERVICE_ROLE_KEY}` };
const lessonArg = process.argv[2];
const r = await fetch(`${base}/rest/v1/lesson_videos?select=lesson_id,dash_manifest_key,drm_encrypted_keys,drm_key_ids&processing_status=eq.ready${lessonArg ? `&lesson_id=eq.${lessonArg}` : ''}&order=created_at.desc&limit=1`, { headers: H });
const rows = r.ok ? await r.json() : [];
if (!rows.length) { bad('no video with processing_status=ready (finish the transcoding first: npm run video:doctor)'); process.exit(1); }
const v = rows[0];
const keys = v.drm_encrypted_keys ?? [];
ok(`lesson ${v.lesson_id} has ${keys.length} stored key(s)`);
for (const k of keys) {
  try {
    const d = createDecipheriv('aes-256-cbc', comKey, Buffer.from(k.id.replaceAll('-', ''), 'hex')); d.setAutoPadding(false);
    const plain = Buffer.concat([d.update(Buffer.from(k.encrypted_key, 'base64')), d.final()]);
    plain.length === 16 ? ok(`key ${k.id}: wrapped key unwraps to 16 bytes with THIS communication key`) : bad('wrapped key has an unexpected length');
  } catch (e) { bad(`cannot unwrap key ${k.id}: ${e.message}`); }
}
console.log('  NOTE  If you changed AXINOM_COMMUNICATION_KEY_* after the video was processed, re-process it (video:requeue); old keys were wrapped with the old key.');

console.log('\n2) Manifest Key IDs (must match the stored keys)');
try {
  const { S3Client, GetObjectCommand } = await import('@aws-sdk/client-s3');
  const s3 = new S3Client({ region: 'auto', endpoint: `https://${env.R2_ACCOUNT_ID}.r2.cloudflarestorage.com`, credentials: { accessKeyId: env.R2_ACCESS_KEY_ID, secretAccessKey: env.R2_SECRET_ACCESS_KEY }, forcePathStyle: true });
  const obj = await s3.send(new GetObjectCommand({ Bucket: env.R2_BUCKET, Key: v.dash_manifest_key }));
  const mpd = await obj.Body.transformToString();
  const kids = [...new Set([...mpd.matchAll(/default_KID=["']([0-9a-f-]{32,36})["']/gi)].map((m) => m[1].toLowerCase()))];
  const stored = keys.map((k) => k.id.toLowerCase());
  console.log(`        manifest KIDs: ${kids.join(', ') || '(none)'}`);
  kids.length && kids.every((k) => stored.includes(k)) ? ok('manifest Key ID matches the stored key') : bad('manifest Key ID does NOT match the stored key (re-process the video)');
  /widevine|edef8ba9/i.test(mpd) ? ok('manifest contains Widevine protection') : warn('manifest has no Widevine ContentProtection');
  /playready|9a04f079/i.test(mpd) ? ok('manifest contains PlayReady protection') : warn('manifest has no PlayReady ContentProtection');
  console.log('\n3) R2 CORS (browser must be allowed to fetch segments from the app origin)');
  try {
    const { GetObjectCommand: G } = await import('@aws-sdk/client-s3');
    const { getSignedUrl } = await import('@aws-sdk/s3-request-presigner');
    const signed = await getSignedUrl(s3, new G({ Bucket: env.R2_BUCKET, Key: v.dash_manifest_key }), { expiresIn: 120 });
    const pre = await fetch(signed, { method: 'OPTIONS', headers: { origin, 'access-control-request-method': 'GET', 'access-control-request-headers': 'range' } });
    const allowOrigin = pre.headers.get('access-control-allow-origin');
    const allowMethods = (pre.headers.get('access-control-allow-methods') ?? '').toUpperCase();
    const get = await fetch(signed, { headers: { origin, range: 'bytes=0-15' } });
    const getOrigin = get.headers.get('access-control-allow-origin');
    if (pre.ok && (allowOrigin === '*' || allowOrigin === origin) && allowMethods.includes('GET') && (getOrigin === '*' || getOrigin === origin)) ok(`R2 allows GET + Range from ${origin}`);
    else bad(`R2 CORS blocks the browser (preflight HTTP ${pre.status}, allow-origin=${allowOrigin}, allow-methods=${allowMethods || 'none'}). Fix: Cloudflare dashboard > R2 > ${env.R2_BUCKET} > Settings > CORS policy: allowed origins ["${origin}"], methods GET, HEAD, PUT, headers ["*"], expose ["ETag"]. This is a very common cause of "could not get a DRM license".`);
  } catch (e) { warn(`CORS test could not run: ${e.message}`); }
} catch (e) { bad(`manifest check failed: ${String(e.name ?? e.message)}`); }

console.log('\n4) Axinom license service');
for (const [name, url] of Object.entries(urls)) {
  const host = new URL(url).host;
  try {
    const pre = await fetch(url, { method: 'OPTIONS', headers: { origin, 'access-control-request-method': 'POST', 'access-control-request-headers': 'content-type,x-axdrm-message' } });
    const allow = pre.headers.get('access-control-allow-origin');
    const hdrs = (pre.headers.get('access-control-allow-headers') ?? '').toLowerCase();
    (allow === '*' || allow === origin) && (hdrs.includes('x-axdrm-message') || hdrs === '*') ? ok(`${name} (${host}): CORS preflight allows the player request`) : bad(`${name} (${host}): CORS preflight rejected (allow-origin=${allow}, allow-headers=${hdrs || 'none'})`);
  } catch (e) { bad(`${name} (${host}): unreachable (${e.cause?.code ?? e.message}). Check the tenant license URL and your internet/DNS.`); continue; }
  const probeBody = Buffer.from([8, 1]); // not a real CDM challenge: it only shows whether the TOKEN is accepted
  const send = async (token) => { const res = await fetch(url, { method: 'POST', headers: { 'content-type': 'application/octet-stream', 'x-axdrm-message': token }, body: probeBody }); const full = (await res.text()).replace(/\s+/g, ' '); return { status: res.status, text: full.slice(0, 140), full }; };
  try {
    const good = await send(makeToken(keys));
    const forged = await send(makeToken(keys, true));
    console.log(`        valid token  -> HTTP ${good.status} ${good.text}`);
    console.log(`        forged token -> HTTP ${forged.status} ${forged.text}`);
    const same = good.status === forged.status && good.full === forged.full;
    if (same && name === 'Widevine') bad(`${name}: Axinom answers the same for a valid and a forged token: the communication key/ID does not belong to this tenant (copy the pair from Axinom Portal > DRM > Communication Keys)`);
    else if (same) warn(`${name}: inconclusive (PlayReady returns the same SOAP fault for any malformed request). Widevine, used by Chrome/Edge/Android, is the decisive check.`);
    else ok(`${name}: Axinom distinguishes your signed token from a forged one (credentials are accepted)`);
  } catch (e) { bad(`${name}: request failed (${e.message})`); }
}
console.log(problems ? `\nResult: ${problems} problem(s). Fix the FAIL lines, then reload the lesson.\n` : '\nResult: credentials, keys and CORS look right. If playback still fails, open the browser console and read the "[player] Shaka NNNN" line shown under the error.\n');
