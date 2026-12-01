const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;
const ASSET = /^(?:(?:144|240|270|360|480|540|720|1080)p|audio)\/(?:init\.mp4|segment_\d{1,8}\.m4s)$/;
const MAX_TOKEN_SECONDS = 120;

function b64urlToBytes(value) {
  const normalized = value.replace(/-/g, '+').replace(/_/g, '/') + '='.repeat((4 - value.length % 4) % 4);
  const binary = atob(normalized);
  return Uint8Array.from(binary, (char) => char.charCodeAt(0));
}

async function verifyToken(token, secret) {
  if (!token || token.length > 4096 || !secret || secret.length < 32) return null;
  const [payload, signature, extra] = token.split('.');
  if (!payload || !signature || extra !== undefined) return null;
  let claims;
  try { claims = JSON.parse(new TextDecoder().decode(b64urlToBytes(payload))); } catch { return null; }
  if (claims?.v !== 1 || !UUID.test(claims.sub ?? '') || !UUID.test(claims.lesson ?? '') || !/^[a-f0-9]{32}$/.test(claims.session ?? '')) return null;
  if (typeof claims.iat !== 'number' || typeof claims.exp !== 'number') return null;
  const now = Math.floor(Date.now() / 1000);
  if (claims.iat > now + 10 || claims.exp <= now || claims.exp <= claims.iat || claims.exp - claims.iat > MAX_TOKEN_SECONDS) return null;
  if (typeof claims.prefix !== 'string' || !new RegExp(`^hls/${claims.lesson}/[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}/$`, 'i').test(claims.prefix)) return null;

  try {
    const key = await crypto.subtle.importKey('raw', new TextEncoder().encode(secret), { name: 'HMAC', hash: 'SHA-256' }, false, ['verify']);
    const valid = await crypto.subtle.verify('HMAC', key, b64urlToBytes(signature), new TextEncoder().encode(payload));
    return valid ? claims : null;
  } catch { return null; }
}

function corsHeaders(origin, allowedOrigin) {
  const headers = new Headers({
    'Access-Control-Allow-Origin': allowedOrigin,
    'Access-Control-Allow-Methods': 'GET, HEAD, OPTIONS',
    'Access-Control-Allow-Headers': 'Authorization',
    'Access-Control-Max-Age': '300',
    'Vary': 'Origin',
    'Cross-Origin-Resource-Policy': 'cross-origin',
    'X-Content-Type-Options': 'nosniff',
    'Referrer-Policy': 'no-referrer',
  });
  if (origin && origin !== allowedOrigin) headers.delete('Access-Control-Allow-Origin');
  return headers;
}

export default {
  async fetch(request, env, ctx) {
    const allowedOrigin = env.APP_ORIGIN;
    if (!allowedOrigin || !/^https:\/\//.test(allowedOrigin)) return new Response('Service misconfigured', { status: 503 });
    const origin = request.headers.get('Origin');
    if (origin && origin !== allowedOrigin) return new Response('Forbidden', { status: 403 });
    const cors = corsHeaders(origin, allowedOrigin);
    if (request.method === 'OPTIONS') return new Response(null, { status: 204, headers: cors });
    if (request.method !== 'GET' && request.method !== 'HEAD') return new Response('Method not allowed', { status: 405, headers: { ...Object.fromEntries(cors), Allow: 'GET, HEAD, OPTIONS' } });

    const url = new URL(request.url);
    const match = url.pathname.match(/^\/v1\/([0-9a-f-]{36})\/(.+)$/i);
    if (!match || !UUID.test(match[1]) || !ASSET.test(match[2]) || match[2].includes('..') || match[2].includes('\\')) return new Response('Not found', { status: 404, headers: cors });
    if (url.search || request.headers.has('Cookie') || request.headers.has('Range')) return new Response('Bad request', { status: 400, headers: cors });

    const bearer = request.headers.get('Authorization') ?? '';
    if (!bearer.startsWith('Bearer ') || bearer.length > 4200) return new Response('Unauthorized', { status: 401, headers: cors });
    const claims = await verifyToken(bearer.slice(7), env.PLAYBACK_HMAC_SECRET);
    if (!claims || claims.lesson.toLowerCase() !== match[1].toLowerCase()) return new Response('Unauthorized', { status: 401, headers: cors });

    const objectKey = `${claims.prefix}${match[2]}`;
    // The key contains a unique transcode generation. Encrypted immutable segments are safe
    // to share in cache only after every request has passed bearer-token verification.
    const cacheKey = new Request(`https://archai-media-cache.invalid/${encodeURIComponent(objectKey)}`, { method: 'GET' });
    const cache = caches.default;
    let response = await cache.match(cacheKey);
    if (!response) {
      const object = await env.MEDIA.get(objectKey);
      if (!object) return new Response('Not found', { status: 404, headers: cors });
      const contentType = match[2].endsWith('.mp4') ? 'video/mp4' : 'video/iso.segment';
      response = new Response(object.body, {
        status: 200,
        headers: {
          'Content-Type': contentType,
          'Content-Length': String(object.size),
          'ETag': object.httpEtag ?? object.etag,
          'Cache-Control': 'public, max-age=31536000, immutable',
          'Cross-Origin-Resource-Policy': 'cross-origin',
          'X-Content-Type-Options': 'nosniff',
          'Referrer-Policy': 'no-referrer',
        },
      });
      ctx.waitUntil(cache.put(cacheKey, response.clone()));
    }

    const headers = new Headers(response.headers);
    for (const [key, value] of cors) headers.set(key, value);
    headers.set('Cache-Control', 'public, max-age=31536000, immutable');
    return new Response(request.method === 'HEAD' ? null : response.body, { status: response.status, headers });
  },
};
