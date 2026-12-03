import 'server-only';
import { ApiError, type ApiUser } from '@/lib/api';
import { createAdminClient } from '@/lib/supabase/admin';
import { getObjectText, presignGet } from '@/lib/r2';
import { enforceRateLimit } from '@/lib/rate-limit';
import { serverEnv } from '@/lib/env';

const VARIANTS = '(?:144|240|270|360|480|540|720|1080)p';
const SAFE_ASSET = new RegExp(`^(?:master\\.m3u8|manifest\\.mpd|${VARIANTS}/(?:index\\.m3u8|init\\.mp4|segment_\\d{1,8}\\.m4s)|audio/(?:index\\.m3u8|init\\.mp4|segment_\\d{1,8}\\.m4s))$`);
const SAFE_DASH_TEMPLATE = new RegExp(`^(?:${VARIANTS}|audio)/(?:init\\.mp4|segment_\\$Number\\$\\.m4s|segment_\\d{1,8}\\.m4s)$`);
const SAFE_DASH_BASE = new RegExp(`^(?:${VARIANTS}|audio)/$`);
const SESSION_ID = /^[a-f0-9]{32}$/i;
const KID = /^[a-f0-9]{8}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{12}$/i;
const MAX_MANIFEST_BYTES = 2 * 1024 * 1024;
const SEGMENT_URL_TTL_SECONDS = 75;

function headers(type: string) {
  return { 'Content-Type': type, 'Cache-Control': 'private, no-store, max-age=0', 'X-Content-Type-Options': 'nosniff', 'Referrer-Policy': 'no-referrer', 'Vary': 'Cookie, Authorization' };
}
function routeUrl(lessonId: string, assetPath: string, sessionId: string, allowDashTemplate = false) {
  const valid = allowDashTemplate ? SAFE_DASH_TEMPLATE.test(assetPath) : SAFE_ASSET.test(assetPath);
  if (!valid || assetPath.startsWith('/') || assetPath.includes('..') || assetPath.includes('\\')) throw new ApiError(502, 'INVALID_MEDIA_MANIFEST', 'The protected manifest references an invalid asset.');
  return `/api/lessons/${lessonId}/hls/${assetPath}?sessionId=${encodeURIComponent(sessionId)}`;
}

export function rewriteHlsManifest(lessonId: string, rel: string, sessionId: string, manifest: string, keyIds: string[], keyIv: string, edgeBase?: string) {
  // Shaka Packager writes a '## Generated with https://github.com/...' comment into every playlist; comments are not forwarded.
  manifest = manifest.split(/\r?\n/).filter((line) => !line.startsWith('##')).join('\n');
  if (manifest.length > MAX_MANIFEST_BYTES || !manifest.startsWith('#EXTM3U') || /\0|<script|https?:\/\//i.test(manifest)) {
    throw new ApiError(502, 'INVALID_HLS_MANIFEST', 'The protected HLS manifest is invalid.');
  }
  const isMaster = rel === 'master.m3u8';
  const prefix = isMaster ? '' : `${rel.split('/')[0]}/`;
  let fairPlayKeys = 0;
  const rewritten = manifest.split(/\r?\n/).flatMap((line) => {
    const trimmed = line.trim();
    if (!trimmed) return line;
    if (trimmed.startsWith('#')) {
      if (/^#EXT-X-KEY:/i.test(trimmed)) {
        // Packager adds Widevine/PlayReady key lines (data: URIs carrying PSSH/PRO headers) next to the FairPlay one.
        // Safari only needs the FairPlay line and DASH carries the others, so these are dropped (never forwarded) rather than treated as an error.
        if (/\bURI="data:/i.test(trimmed)) {
          if (!/\bKEYFORMAT="(?:urn:uuid:edef8ba9-79d6-4ace-a3c8-27dcd51d21ed|com\.microsoft\.playready)"/i.test(trimmed) || /METHOD=NONE/i.test(trimmed)) {
            throw new ApiError(502, 'INVALID_HLS_MANIFEST', 'Unexpected key signaling was found.');
          }
          return [];
        }
        const uriMatch = trimmed.match(/\bURI="([^"]+)"/i);
        if (!uriMatch || !uriMatch[1].startsWith('skd://') || !/\bMETHOD=SAMPLE-AES(?:-CTR)?\b/i.test(trimmed)) throw new ApiError(502, 'INVALID_HLS_MANIFEST', 'Unencrypted or unexpected key signaling was found.');
        const expected = new Set(keyIds.map((id) => `skd://${id}:${keyIv}`));
        if (!expected.has(uriMatch[1].toLowerCase()) && !expected.has(uriMatch[1])) throw new ApiError(502, 'INVALID_HLS_MANIFEST', 'The manifest references an unauthorized DRM key.');
        if (/METHOD=NONE/i.test(trimmed)) throw new ApiError(502, 'CLEAR_MEDIA_REJECTED', 'Clear media is not allowed.');
        fairPlayKeys += 1;
        return line;
      }
      const uriMatch = trimmed.match(/\bURI="([^"]+)"/i);
      if (!uriMatch) {
        if (/\bURI=/i.test(trimmed)) throw new ApiError(502, 'INVALID_HLS_MANIFEST', 'Unsupported URI syntax in the media manifest.');
        return line;
      }
      // Only playlists and CMAF initialization maps are allowed to carry non-key URIs.
      if (!/^#EXT-X-(?:MEDIA|MAP|I-FRAME-STREAM-INF):/i.test(trimmed)) throw new ApiError(502, 'INVALID_HLS_MANIFEST', 'Unexpected URI reference in protected HLS manifest.');
      const uri = uriMatch[1];
      let asset: string;
      if (isMaster) {
        if (!new RegExp(`^(?:${VARIANTS}/index\\.m3u8|audio/index\\.m3u8)$`).test(uri)) throw new ApiError(502, 'INVALID_HLS_MANIFEST', 'The master playlist references an invalid rendition.');
        asset = uri;
      } else {
        if (uri !== 'init.mp4') throw new ApiError(502, 'INVALID_HLS_MANIFEST', 'The rendition playlist references an invalid initialization segment.');
        asset = `${prefix}${uri}`;
      }
      const rewrittenUri = !isMaster && asset.endsWith('/init.mp4') && edgeBase
        ? `${edgeBase}/v1/${lessonId}/${asset}`
        : routeUrl(lessonId, asset, sessionId);
      return line.replace(uriMatch[0], `URI="${rewrittenUri}"`);
    }
    if (isMaster) {
      if (!new RegExp(`^(?:${VARIANTS}/index\\.m3u8|audio/index\\.m3u8)$`).test(trimmed)) throw new ApiError(502, 'INVALID_HLS_MANIFEST', 'The master playlist contains an invalid rendition path.');
      return routeUrl(lessonId, trimmed, sessionId);
    }
    if (!/^segment_\d{1,8}\.m4s$/.test(trimmed)) throw new ApiError(502, 'INVALID_HLS_MANIFEST', 'The rendition playlist contains an invalid media path.');
    const asset = `${prefix}${trimmed}`;
    return edgeBase ? `${edgeBase}/v1/${lessonId}/${asset}` : routeUrl(lessonId, asset, sessionId);
  }).join('\n');
  // A rendition playlist without a FairPlay key line is not protected for Safari (this is the case for CENC packaging): refuse it.
  if (!isMaster && fairPlayKeys === 0) throw new ApiError(502, 'INVALID_HLS_MANIFEST', 'The playlist carries no FairPlay key.');
  return rewritten;
}

/**
 * Videos processed before 2.2.2 carry a LIVE manifest (type="dynamic", refreshed every 5 s): the player shows no duration, stalls and
 * re-downloads the manifest endlessly. Convert it to an on-demand (static) manifest on the fly, deriving the duration from the segment timeline.
 */
export function ensureStaticDash(manifest: string): string {
  if (!/<MPD[^>]*\btype="dynamic"/.test(manifest)) return manifest;
  let maxSeconds = 0;
  for (const template of manifest.matchAll(/<SegmentTemplate\b[^>]*\btimescale="(\d+)"[^>]*>([\s\S]*?)<\/SegmentTemplate>/g)) {
    const timescale = Number(template[1]);
    let cursor = 0;
    for (const s of template[2]!.matchAll(/<S\b([^>]*)\/>/g)) {
      const attrs = s[1]!;
      const t = /\bt="(\d+)"/.exec(attrs);
      const d = Number(/\bd="(\d+)"/.exec(attrs)?.[1] ?? 0);
      const r = Number(/\br="(-?\d+)"/.exec(attrs)?.[1] ?? 0);
      if (t) cursor = Number(t[1]);
      cursor += d * (Math.max(r, 0) + 1);
    }
    if (timescale > 0) maxSeconds = Math.max(maxSeconds, cursor / timescale);
  }
  if (maxSeconds <= 0) throw new ApiError(502, 'INVALID_DASH_MANIFEST', 'The protected manifest has no timeline.');
  return manifest.replace(/<MPD\b[^>]*>/, (tag) => {
    const cleaned = tag
      .replace(/\s+type="dynamic"/, '')
      .replace(/\s+(?:availabilityStartTime|minimumUpdatePeriod|timeShiftBufferDepth|publishTime|suggestedPresentationDelay)="[^"]*"/g, '')
      .replace(/\s+mediaPresentationDuration="[^"]*"/, '');
    return cleaned.replace(/>$/, ` type="static" mediaPresentationDuration="PT${maxSeconds.toFixed(3)}S">`);
  });
}

export function rewriteDashManifest(lessonId: string, sessionId: string, manifest: string, keyIds: string[], edgeBase?: string) {
  manifest = ensureStaticDash(manifest);
  if (manifest.length > MAX_MANIFEST_BYTES || !/<MPD\b/.test(manifest) || /<!DOCTYPE|<!ENTITY|<BaseURL\b|<Location\b|xlink:href/i.test(manifest)) {
    throw new ApiError(502, 'INVALID_DASH_MANIFEST', 'The protected DASH manifest is invalid.');
  }
  const declaredKids = [...manifest.matchAll(/(?:cenc:)?default_KID=["']([^"']+)["']/gi)].map((match) => match[1].toLowerCase());
  if (!declaredKids.length || declaredKids.some((id) => !keyIds.includes(id))) throw new ApiError(502, 'INVALID_DASH_MANIFEST', 'The DASH manifest references an unauthorized DRM key.');
  if (!/edef8ba9-79d6-4ace-a3c8-27dcd51d21ed/i.test(manifest) || !/9a04f079-9840-4286-ab92-e65be0885f95/i.test(manifest)) throw new ApiError(502, 'INVALID_DASH_MANIFEST', 'The manifest is missing a required multi-DRM protection system.');
  let rewrites = 0;
  const rewritten = manifest.replace(/(initialization|media|sourceURL)=(['"])([^'"]+)\2/g, (_whole, attr: string, quote: string, uri: string) => {
    const normalized = uri.replaceAll('\\', '/');
    if (!SAFE_DASH_TEMPLATE.test(normalized)) throw new ApiError(502, 'INVALID_DASH_MANIFEST', 'The DASH manifest contains an invalid media path.');
    rewrites += 1;
    const target = (edgeBase ? `${edgeBase}/v1/${lessonId}/${normalized}` : routeUrl(lessonId, normalized, sessionId, true)).replaceAll('&', '&amp;');
    return `${attr}=${quote}${target}${quote}`;
  });
  if (rewrites < 2) throw new ApiError(502, 'INVALID_DASH_MANIFEST', 'The DASH manifest is missing required protected media templates.');
  // All remaining HTTP URLs are rejected so a poisoned manifest cannot exfiltrate playback tokens.
  if (/(?:href|src|media|initialization|sourceURL)=["'](?:https?:|\/\/|data:|javascript:)/i.test(rewritten)) throw new ApiError(502, 'INVALID_DASH_MANIFEST', 'External media references are forbidden.');
  return rewritten;
}

// Segment authorization is verified in full on every manifest request and then re-used for a few seconds. Without this every
// ~6s segment cost six sequential database round trips (slow stalls, and Shaka mistook the latency for low bandwidth).
// Revocation therefore takes effect within AUTH_CACHE_MS; license/session heartbeats and the 90s grant TTL bound the rest.
const AUTH_CACHE_MS = 15_000;
const authCache = new Map<string, { until: number; outputPrefix: string }>();
function rememberAuthorization(key: string, outputPrefix: string) {
  const now = Date.now();
  if (authCache.size > 5000) { for (const [k, v] of authCache) if (v.until <= now) authCache.delete(k); if (authCache.size > 5000) authCache.clear(); }
  authCache.set(key, { until: now + AUTH_CACHE_MS, outputPrefix });
}

export async function serveHlsAsset(ctx: ApiUser, lessonId: string, assetPathParts: string[], sessionId: string) {
  const rel = assetPathParts.join('/');
  if (!SAFE_ASSET.test(rel) || !SESSION_ID.test(sessionId)) throw new ApiError(404, 'NOT_FOUND', 'Media asset not found.');
  const isManifest = rel === 'manifest.mpd' || rel === 'master.m3u8' || rel.endsWith('/index.m3u8');
  const cacheKey = `${ctx.user.id}|${lessonId}|${sessionId.toLowerCase()}`;
  if (!isManifest) {
    const hit = authCache.get(cacheKey);
    if (hit && hit.until > Date.now()) {
      const cachedUrl = await presignGet({ key: `${hit.outputPrefix}${rel}`, expiresIn: SEGMENT_URL_TTL_SECONDS, disposition: 'inline' });
      return new Response(null, { status: 307, headers: { ...headers('application/octet-stream'), Location: cachedUrl } });
    }
  }
  await enforceRateLimit(`hls:${ctx.user.id}`, 60, 360);
  const { data: allowed, error: accessError } = await ctx.supabase.rpc('can_access_lesson', { p_lesson_id: lessonId });
  if (accessError || !allowed) throw new ApiError(403, 'NO_ACCESS', 'Course access is no longer available.');
  const admin = createAdminClient();
  const [{ data: lesson, error: lessonError }, { data: video, error: videoError }, { data: session, error: sessionError }] = await Promise.all([
    admin.from('lessons').select('availability_starts_at,availability_ends_at').eq('id', lessonId).maybeSingle(),
    admin.from('lesson_videos').select('object_key,stream_manifest_key,dash_manifest_key,processing_status,status,drm_protected,drm_provider,drm_key_ids,drm_key_iv').eq('lesson_id', lessonId).maybeSingle(),
    admin.from('playback_sessions').select('session_id,last_seen_at').eq('session_id', sessionId).eq('user_id', ctx.user.id).eq('lesson_id', lessonId).maybeSingle(),
  ]);
  if (lessonError || videoError || sessionError) throw new ApiError(503, 'MEDIA_AUTH_UNAVAILABLE', 'Media authorization is temporarily unavailable.');
  const now = Date.now();
  if (!lesson) throw new ApiError(404, 'NOT_FOUND', 'Lesson not found.');
  if (lesson.availability_starts_at && now < Date.parse(lesson.availability_starts_at)) throw new ApiError(403, 'LESSON_NOT_OPEN', 'This lesson is not available yet.');
  if (lesson.availability_ends_at && now >= Date.parse(lesson.availability_ends_at)) throw new ApiError(403, 'LESSON_CLOSED', 'This lesson is no longer available.');
  if (!video || video.status !== 'ready' || video.processing_status !== 'ready' || video.drm_protected !== true || video.drm_provider !== 'axinom' || !video.stream_manifest_key || !video.dash_manifest_key) throw new ApiError(409, 'VIDEO_NOT_READY', 'DRM-protected video is not ready.');
  if (!session) throw new ApiError(403, 'PLAYBACK_SESSION_INVALID', 'Playback session is invalid. Reload the lesson.');
  const lastSeen = Date.parse(session.last_seen_at ?? '');
  if (!Number.isFinite(lastSeen) || Date.now() - lastSeen > 3 * 60_000) throw new ApiError(403, 'PLAYBACK_SESSION_INVALID', 'Playback session expired. Reload the lesson.');

  const keyIds = Array.isArray(video.drm_key_ids) ? video.drm_key_ids.filter((id: unknown): id is string => typeof id === 'string' && KID.test(id)) : [];
  const keyIv = typeof video.drm_key_iv === 'string' ? video.drm_key_iv.toLowerCase() : '';
  if (!keyIds.length || !/^[a-f0-9]{32}$/.test(keyIv)) throw new ApiError(409, 'DRM_METADATA_INVALID', 'DRM metadata is incomplete.');
  const outputPrefix = video.stream_manifest_key.slice(0, video.stream_manifest_key.lastIndexOf('/') + 1);
  const expectedPrefix = new RegExp(`^hls/${lessonId}/[0-9a-f-]{36}/$`, 'i');
  if (!expectedPrefix.test(outputPrefix) || video.stream_manifest_key !== `${outputPrefix}master.m3u8` || video.dash_manifest_key !== `${outputPrefix}manifest.mpd`) {
    throw new ApiError(409, 'DRM_METADATA_INVALID', 'Protected media output paths are invalid.');
  }

  rememberAuthorization(cacheKey, outputPrefix);

  if (rel === 'manifest.mpd') {
    const manifest = await getObjectText(video.dash_manifest_key);
    const rewritten = rewriteDashManifest(lessonId, sessionId, manifest, keyIds, serverEnv().MEDIA_EDGE_BASE_URL?.replace(/\/$/, ''));
    return new Response(rewritten, { status: 200, headers: headers('application/dash+xml; charset=utf-8') });
  }

  if (rel === 'master.m3u8' || rel.endsWith('/index.m3u8')) {
    const key = rel === 'master.m3u8' ? video.stream_manifest_key : `${outputPrefix}${rel}`;
    const manifest = await getObjectText(key);
    const rewritten = rewriteHlsManifest(lessonId, rel, sessionId, manifest, keyIds, keyIv, serverEnv().MEDIA_EDGE_BASE_URL?.replace(/\/$/, ''));
    return new Response(rewritten, { status: 200, headers: headers('application/vnd.apple.mpegurl; charset=utf-8') });
  }

  // Segments are already encrypted by Shaka Packager. Never proxy their bytes through application memory.
  // Re-check authorization before issuing each short-lived URL to an object in the private bucket.
  const objectKey = `${outputPrefix}${rel}`;
  const signedUrl = await presignGet({ key: objectKey, expiresIn: SEGMENT_URL_TTL_SECONDS, disposition: 'inline' });
  return new Response(null, { status: 307, headers: { ...headers('application/octet-stream'), Location: signedUrl } });
}
