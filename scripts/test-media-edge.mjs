import assert from 'node:assert/strict';
import { createHmac } from 'node:crypto';
import worker from '../workers/media-edge/index.mjs';

const secret = 'media-edge-secret-for-local-test-only-0123456789';
const appOrigin = 'https://academy.example.com';
const lesson = '11111111-1111-4111-8111-111111111111';
const generation = '22222222-2222-4222-8222-222222222222';
const now = Math.floor(Date.now() / 1000);
const claims = { v: 1, sub: '33333333-3333-4333-8333-333333333333', lesson, session: 'a'.repeat(32), prefix: `hls/${lesson}/${generation}/`, iat: now, exp: now + 90 };
const payload = Buffer.from(JSON.stringify(claims)).toString('base64url');
const sign = (value) => { const encoded = Buffer.from(JSON.stringify(value)).toString('base64url'); return `${encoded}.${createHmac('sha256', secret).update(encoded).digest('base64url')}`; };
const token = sign(claims);
let cache = null;
globalThis.caches = { default: { match: async () => cache, put: async (_key, response) => { cache = response; } } };
const fetched = [];
const env = {
  APP_ORIGIN: appOrigin,
  PLAYBACK_HMAC_SECRET: secret,
  MEDIA: { get: async (key) => { fetched.push(key); return { body: new Blob(['encrypted-cmaf']).stream(), size: 13, etag: 'etag-test', httpEtag: '"etag-test"' }; } },
};
const ctx = { waitUntil: (promise) => { void promise; } };
const url = `https://media.example.com/v1/${lesson}/720p/segment_1.m4s`;

const denied = await worker.fetch(new Request(url, { headers: { Origin: appOrigin } }), env, ctx);
assert.equal(denied.status, 401, 'missing bearer token must be rejected');
const badOrigin = await worker.fetch(new Request(url, { headers: { Origin: 'https://attacker.example', Authorization: `Bearer ${token}` } }), env, ctx);
assert.equal(badOrigin.status, 403, 'unexpected origin must be rejected');
const tampered = `${payload}.${'A'.repeat(43)}`;
const expiredToken = sign({ ...claims, iat: now - 300, exp: now - 210 });
const badSignature = await worker.fetch(new Request(url, { headers: { Origin: appOrigin, Authorization: `Bearer ${tampered}` } }), env, ctx);
assert.equal(badSignature.status, 401, 'invalid HMAC must be rejected');
const expired = await worker.fetch(new Request(url, { headers: { Origin: appOrigin, Authorization: `Bearer ${expiredToken}` } }), env, ctx);
assert.equal(expired.status, 401, 'expired bearer tokens must be rejected');
const wrongLesson = await worker.fetch(new Request(url.replace(lesson, '44444444-4444-4444-8444-444444444444'), { headers: { Origin: appOrigin, Authorization: `Bearer ${token}` } }), env, ctx);
assert.equal(wrongLesson.status, 401, 'tokens must be bound to the authorized lesson');
const withQuery = await worker.fetch(new Request(`${url}?download=1`, { headers: { Origin: appOrigin, Authorization: `Bearer ${token}` } }), env, ctx);
assert.equal(withQuery.status, 400, 'query strings are not allowed on cached media paths');
const withCookie = await worker.fetch(new Request(url, { headers: { Origin: appOrigin, Cookie: 'session=not-allowed', Authorization: `Bearer ${token}` } }), env, ctx);
assert.equal(withCookie.status, 400, 'cookies must never be forwarded to the media edge');
const withRange = await worker.fetch(new Request(url, { headers: { Origin: appOrigin, Range: 'bytes=0-1', Authorization: `Bearer ${token}` } }), env, ctx);
assert.equal(withRange.status, 400, 'range requests are disallowed on immutable encrypted CMAF objects');
const wrongMethod = await worker.fetch(new Request(url, { method: 'POST', headers: { Origin: appOrigin, Authorization: `Bearer ${token}` } }), env, ctx);
assert.equal(wrongMethod.status, 405, 'media edge must be read-only');
const allowed = await worker.fetch(new Request(url, { headers: { Origin: appOrigin, Authorization: `Bearer ${token}` } }), env, ctx);
assert.equal(allowed.status, 200);
assert.equal(allowed.headers.get('Cache-Control'), 'public, max-age=31536000, immutable');
assert.equal(await allowed.text(), 'encrypted-cmaf');
assert.deepEqual(fetched, [`${claims.prefix}720p/segment_1.m4s`]);
const badPath = await worker.fetch(new Request(`https://media.example.com/v1/${lesson}/720p/%2e%2e/secret`, { headers: { Origin: appOrigin, Authorization: `Bearer ${token}` } }), env, ctx);
assert.equal(badPath.status, 404, 'path traversal must not reach R2');
console.log('Media edge smoke test passed: missing/invalid/expired token, lesson binding, cross-origin, query/cookie/range/method rejection, cache headers, exact R2 key and path traversal.');
