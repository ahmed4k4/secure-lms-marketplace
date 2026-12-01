import http from 'k6/http';
import { check, sleep } from 'k6';

const baseUrl = (__ENV.BASE_URL || '').replace(/\/$/, '');
const lessonId = __ENV.LESSON_ID || '';
let cookies = [];
try { cookies = JSON.parse(__ENV.AUTH_COOKIES_JSON || '[]'); } catch { throw new Error('AUTH_COOKIES_JSON must be a JSON array of cookie header strings.'); }

const playbackEnabled = Boolean(lessonId && cookies.length);
const stages = [
  { duration: __ENV.RAMP_DURATION || '30s', target: Number(__ENV.RAMP_VUS || 10) },
  { duration: __ENV.HOLD_DURATION || '2m', target: Number(__ENV.RAMP_VUS || 10) },
  { duration: '30s', target: 0 },
];

export const options = {
  scenarios: {
    public_catalog: { executor: 'ramping-vus', startVUs: 0, stages, exec: 'publicCatalog', gracefulRampDown: '10s' },
    ...(playbackEnabled ? { protected_playback: { executor: 'constant-vus', vus: Math.min(cookies.length, Number(__ENV.PLAYBACK_VUS || cookies.length)), duration: __ENV.PLAYBACK_DURATION || '2m', exec: 'protectedPlayback', gracefulStop: '15s' } } : {}),
  },
  thresholds: {
    http_req_failed: ['rate<0.03'],
    http_req_duration: ['p(95)<1500', 'p(99)<3000'],
  },
};

function requireBaseUrl() {
  if (!/^https?:\/\//i.test(baseUrl)) throw new Error('Set BASE_URL to the staging URL, for example https://staging.example.com.');
}

export function publicCatalog() {
  requireBaseUrl();
  const health = http.get(`${baseUrl}/api/health`, { tags: { route: 'health' } });
  check(health, { 'health responds 200': (r) => r.status === 200 && r.json('ok') === true });
  const catalog = http.get(`${baseUrl}/courses`, { tags: { route: 'catalog' } });
  check(catalog, { 'catalog responds successfully': (r) => r.status === 200 });
  sleep(1);
}

export function protectedPlayback() {
  requireBaseUrl();
  if (!lessonId || !cookies.length) throw new Error('Set LESSON_ID and AUTH_COOKIES_JSON for protected playback tests.');
  const cookie = cookies[(__VU - 1) % cookies.length];
  if (typeof cookie !== 'string' || !cookie.includes('=')) throw new Error('Each AUTH_COOKIES_JSON entry must be a complete Cookie header value.');
  const sessionId = String(__VU).padStart(32, '0');
  const response = http.post(`${baseUrl}/api/lessons/${lessonId}/playback`, JSON.stringify({ sessionId }), {
    headers: { 'Content-Type': 'application/json', Cookie: cookie },
    tags: { route: 'playback-grant' },
  });
  check(response, {
    'playback grant returns 200': (r) => r.status === 200,
    'playback grant is DRM protected': (r) => r.status === 200 && r.json('streamType') === 'drm' && Boolean(r.json('drm')),
  });
  sleep(1);
}
