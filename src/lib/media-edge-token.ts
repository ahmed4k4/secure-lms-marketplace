import 'server-only';
import { createHmac } from 'node:crypto';
import { serverEnv } from '@/lib/env';

export type MediaEdgeClaims = {
  v: 1;
  sub: string;
  lesson: string;
  session: string;
  prefix: string;
  iat: number;
  exp: number;
};

function encode(value: unknown) {
  return Buffer.from(JSON.stringify(value)).toString('base64url');
}

/**
 * Issues a short bearer token for encrypted CMAF objects only. The edge worker verifies
 * this token locally and caches immutable encrypted segments without querying Postgres
 * for every six-second media request.
 */
export function createMediaEdgeToken(input: Omit<MediaEdgeClaims, 'v' | 'iat' | 'exp'>, ttlSeconds = 90) {
  if (!/^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i.test(input.sub) || !/^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i.test(input.lesson) || !/^[a-f0-9]{32}$/i.test(input.session)) {
    throw new Error('MEDIA_EDGE_CLAIMS_INVALID');
  }
  if (!new RegExp(`^hls/${input.lesson}/[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}/$`, 'i').test(input.prefix)) throw new Error('MEDIA_EDGE_PREFIX_INVALID');
  const now = Math.floor(Date.now() / 1000);
  const ttl = Math.max(30, Math.min(Math.floor(ttlSeconds), 120));
  const payload = encode({ ...input, v: 1, iat: now, exp: now + ttl } satisfies MediaEdgeClaims);
  const signature = createHmac('sha256', serverEnv().PLAYBACK_HMAC_SECRET).update(payload).digest('base64url');
  return `${payload}.${signature}`;
}
