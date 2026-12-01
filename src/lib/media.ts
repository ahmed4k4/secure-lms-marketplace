import { randomUUID } from 'node:crypto';
import 'server-only';
import { ApiError, type ApiUser } from '@/lib/api';
import { createAdminClient } from '@/lib/supabase/admin';
import { enforceRateLimit, rateLimit } from '@/lib/rate-limit';
import { getSettings } from '@/lib/settings';
import { audit } from '@/lib/audit';
import { serverEnv } from '@/lib/env';
import { clientIp, hashIp, watermarkId } from '@/lib/security';
import { createAxinomLicenseToken, getAxinomPublicConfig } from '@/lib/drm/axinom';
import { createMediaEdgeToken } from '@/lib/media-edge-token';
import { RESOURCE_TYPES, VIDEO_TYPES, resourceKey, sniffMatchesType, sniffVideo, videoKey } from '@/lib/media-rules';
import { abortMultipartUpload, createMultipartUpload, deleteObject, deleteObjectsByPrefix, headObject, presignGet, presignPut, presignUploadPart, readHead } from '@/lib/r2';
import type { z } from 'zod';
import type { uploadRequestSchema } from '@/lib/validation';

const MB = 1024 * 1024;
type UploadRequest = z.infer<typeof uploadRequestSchema>;

async function assertCanManageLesson(ctx: ApiUser, lessonId: string) {
  const { data: lesson } = await ctx.supabase.from('lessons').select('id, course_id, type').eq('id', lessonId).maybeSingle();
  if (!lesson) throw new ApiError(404, 'NOT_FOUND', 'Lesson not found.');
  const { data: ok } = await ctx.supabase.rpc('can_manage_course', { p_course_id: lesson.course_id });
  if (!ok) throw new ApiError(403, 'FORBIDDEN', 'You cannot manage this course.');
  return lesson as { id: string; course_id: string; type: 'video' | 'text' };
}

/** Step 1 of an upload: authorize, validate, record a pending row, and return a short-lived signed PUT URL. */
export async function createUploadSession(ctx: ApiUser, input: UploadRequest) {
  await enforceRateLimit(`upload:${ctx.user.id}`, 3600, 40);
  const lesson = await assertCanManageLesson(ctx, input.lessonId);
  const settings = await getSettings();
  const admin = createAdminClient();

  if (input.kind === 'video') {
    if (lesson.type !== 'video') throw new ApiError(422, 'WRONG_LESSON_TYPE', 'This lesson is not a video lesson.');
    if (!VIDEO_TYPES[input.contentType]) throw new ApiError(415, 'UNSUPPORTED_TYPE', 'Use MP4, WebM or MOV video.');
    if (input.sizeBytes > settings.max_video_mb * MB) throw new ApiError(413, 'FILE_TOO_LARGE', `Maximum video size is ${settings.max_video_mb} MB.`);
    if (input.durationSeconds && input.durationSeconds > settings.max_video_minutes * 60) {
      throw new ApiError(422, 'VIDEO_TOO_LONG', `Maximum video length is ${settings.max_video_minutes} minutes.`);
    }

    // Reserve storage atomically before creating an R2 upload; concurrent uploads cannot overbook quota.
    const { data: reservationId, error: reservationError } = await admin.rpc('reserve_instructor_video_upload', {
      p_user_id: ctx.user.id, p_lesson_id: input.lessonId, p_size_bytes: input.sizeBytes,
      p_quota_bytes: settings.instructor_storage_quota_mb * MB,
    });
    if (reservationError) {
      const message = reservationError.message ?? '';
      if (message.includes('quota_exceeded')) throw new ApiError(413, 'QUOTA_EXCEEDED', 'Your storage quota would be exceeded.');
      if (message.includes('upload_in_progress')) throw new ApiError(409, 'UPLOAD_IN_PROGRESS', 'An upload for this lesson is already in progress.');
      if (message.includes('active_account_required')) throw new ApiError(403, 'ACCOUNT_INACTIVE', 'An active account is required to upload this video.');
      throw new ApiError(503, 'QUOTA_RESERVATION_UNAVAILABLE', 'Could not reserve storage for this upload. Please retry.');
    }
    if (typeof reservationId !== 'string') throw new ApiError(503, 'QUOTA_RESERVATION_UNAVAILABLE', 'Could not reserve storage for this upload. Please retry.');
    const releaseReservation = async () => {
      await admin.from('video_upload_reservations').update({ status: 'cancelled' }).eq('id', reservationId).eq('status', 'reserved');
    };

    // A managed-course administrator may replace a video uploaded by another instructor.
    // The authorization above is course-scoped, so look up the single lesson row by lesson_id.
    const { data: existing, error: existingError } = await admin.from('lesson_videos')
      .select('object_key, stream_manifest_key').eq('lesson_id', input.lessonId).maybeSingle();
    if (existingError) {
      await releaseReservation();
      throw new ApiError(503, 'OLD_VIDEO_LOOKUP_FAILED', 'The existing lesson video could not be checked safely.');
    }
    if (existing?.object_key) {
      await deleteObject(existing.object_key).catch(() => undefined);
      if (existing.stream_manifest_key) await deleteObjectsByPrefix(existing.stream_manifest_key.slice(0, existing.stream_manifest_key.lastIndexOf('/') + 1)).catch(() => undefined);
      const { error: removeError } = await admin.from('lesson_videos').delete().eq('lesson_id', input.lessonId);
      if (removeError) {
        await releaseReservation();
        throw new ApiError(503, 'OLD_VIDEO_REPLACE_FAILED', 'The existing lesson video could not be replaced safely.');
      }
    }
    const key = videoKey(lesson.course_id, input.lessonId, input.contentType);
    const { error } = await admin.from('lesson_videos').insert({
      lesson_id: input.lessonId, object_key: key, content_type: input.contentType, size_bytes: input.sizeBytes,
      duration_seconds: input.durationSeconds ?? null, status: 'pending_upload', uploaded_by: ctx.user.id,
    });
    if (error) {
      await releaseReservation();
      throw new ApiError(500, 'DB_ERROR', 'Could not start the upload.');
    }
    const multipartThreshold = 100 * MB;
    await audit({ actorId: ctx.user.id, action: 'media.upload_started', entityType: 'lesson', entityId: input.lessonId, metadata: { kind: 'video', sizeBytes: input.sizeBytes, multipart: input.sizeBytes > multipartThreshold } });
    if (input.sizeBytes > multipartThreshold) {
      let r2UploadId = '';
      try {
        r2UploadId = await createMultipartUpload(key, input.contentType);
        const { data: session, error: sessionError } = await admin.from('video_upload_sessions').insert({
          lesson_id: input.lessonId, object_key: key, r2_upload_id: r2UploadId, created_by: ctx.user.id,
          expected_size: input.sizeBytes, content_type: input.contentType,
        }).select('id').single();
        if (sessionError || !session) throw new Error('Could not persist multipart session.');
        const partSizeBytes = 64 * MB;
        return { uploadId: input.lessonId, mode: 'multipart' as const, multipartSessionId: session.id, partSizeBytes, partCount: Math.ceil(input.sizeBytes / partSizeBytes), expiresInSeconds: 900 };
      } catch {
        if (r2UploadId) await abortMultipartUpload(key, r2UploadId).catch(() => undefined);
        await admin.from('lesson_videos').update({ status: 'failed', processing_status: 'failed', processing_error: 'Multipart upload initialization failed.' }).eq('lesson_id', input.lessonId);
        await releaseReservation();
        throw new ApiError(503, 'MULTIPART_START_FAILED', 'Could not start the large video upload. Please retry.');
      }
    }
    try {
      const url = await presignPut({ key, contentType: input.contentType, sizeBytes: input.sizeBytes, expiresIn: 900 });
      return { uploadId: input.lessonId, mode: 'single' as const, url, headers: { 'Content-Type': input.contentType }, expiresInSeconds: 900 };
    } catch {
      await admin.from('lesson_videos').update({ status: 'failed', processing_status: 'failed', processing_error: 'Upload URL initialization failed.' }).eq('lesson_id', input.lessonId);
      await releaseReservation();
      throw new ApiError(503, 'UPLOAD_URL_FAILED', 'Could not create a secure upload URL. Please retry.');
    }
  }

  // resource
  if (!RESOURCE_TYPES[input.contentType]) throw new ApiError(415, 'UNSUPPORTED_TYPE', 'This file type is not allowed.');
  if (input.sizeBytes > settings.max_resource_mb * MB) throw new ApiError(413, 'FILE_TOO_LARGE', `Maximum file size is ${settings.max_resource_mb} MB.`);
  const { count } = await admin.from('lesson_resources').select('id', { count: 'exact', head: true }).eq('lesson_id', input.lessonId);
  if ((count ?? 0) >= 20) throw new ApiError(422, 'TOO_MANY_RESOURCES', 'A lesson can have at most 20 attachments.');
  const key = resourceKey(lesson.course_id, input.lessonId, input.filename);
  const { data: row, error } = await admin.from('lesson_resources').insert({
    lesson_id: input.lessonId, course_id: lesson.course_id, title: input.filename.slice(0, 200), object_key: key,
    content_type: input.contentType, size_bytes: input.sizeBytes, status: 'pending_upload', uploaded_by: ctx.user.id,
  }).select('id').single();
  if (error || !row) throw new ApiError(500, 'DB_ERROR', 'Could not start the upload.');
  const url = await presignPut({ key, contentType: input.contentType, sizeBytes: input.sizeBytes, expiresIn: 900 });
  return { uploadId: row.id as string, url, headers: { 'Content-Type': input.contentType }, expiresInSeconds: 900 };
}

/** Step 2: verify what actually landed in R2 (size, type, magic bytes) before marking it usable. */
export async function confirmUpload(ctx: ApiUser, kind: 'video' | 'resource', id: string, durationSeconds?: number) {
  const admin = createAdminClient();
  const settings = await getSettings();
  const table = kind === 'video' ? 'lesson_videos' : 'lesson_resources';
  const { data: row } = await admin.from(table).select('*').eq(kind === 'video' ? 'lesson_id' : 'id', id).maybeSingle();
  if (!row) throw new ApiError(404, 'NOT_FOUND', 'Upload not found.');
  await assertCanManageLesson(ctx, kind === 'video' ? id : row.lesson_id);
  if (row.status === 'ready') return { status: 'ready' as const };

  const fail = async (status: number, code: string, message: string): Promise<never> => {
    await deleteObject(row.object_key).catch(() => undefined);
    await admin.from(table).update({ status: 'failed' }).eq(kind === 'video' ? 'lesson_id' : 'id', id);
    if (kind === 'video') await admin.from('video_upload_reservations').update({ status: 'cancelled' }).eq('lesson_id', id).eq('status', 'reserved');
    throw new ApiError(status, code, message);
  };

  let head: { size: number; contentType: string };
  try {
    head = await headObject(row.object_key);
  } catch {
    throw new ApiError(409, 'UPLOAD_NOT_FOUND', 'The file has not arrived in storage yet.');
  }
  const maxBytes = (kind === 'video' ? settings.max_video_mb : settings.max_resource_mb) * MB;
  if (head.size !== Number(row.size_bytes) || head.size > maxBytes) await fail(422, 'SIZE_MISMATCH', 'Uploaded file size does not match.');
  if (head.contentType !== row.content_type) await fail(422, 'TYPE_MISMATCH', 'Uploaded file type does not match.');
  if (kind === 'video' && !sniffMatchesType(sniffVideo(await readHead(row.object_key)), row.content_type)) {
    await fail(422, 'NOT_A_VIDEO', 'The file does not look like a valid video.');
  }

  const verifiedUpdate = kind === 'video'
    ? { status: 'ready', verified_at: new Date().toISOString(), processing_status: 'queued', stream_manifest_key: null, dash_manifest_key: null, drm_protected: false, drm_provider: null, drm_key_ids: [], drm_encrypted_keys: [], drm_key_iv: null, processing_error: null }
    : { status: 'ready' };
  const { error: markReadyError } = await admin.from(table).update(verifiedUpdate).eq(kind === 'video' ? 'lesson_id' : 'id', id);
  if (markReadyError) throw new ApiError(500, 'MEDIA_VERIFY_UPDATE_FAILED', 'The upload was received, but its verification status could not be saved. Please retry verification.');
  if (kind === 'video') {
    const { data: video } = await admin.from('lesson_videos').select('object_key').eq('lesson_id', id).maybeSingle();
    if (video?.object_key) {
      const { error: queueError } = await admin.from('video_transcode_jobs').insert({ lesson_id: id, source_key: video.object_key, output_prefix: `hls/${id}/${randomUUID()}` });
      if (queueError) {
        await admin.from('lesson_videos').update({ processing_status: 'failed', stream_manifest_key: null, dash_manifest_key: null, drm_protected: false, drm_provider: null, drm_key_ids: [], drm_encrypted_keys: [], drm_key_iv: null, processing_error: 'Could not enqueue the Multi-DRM transcode job.' }).eq('lesson_id', id);
        await admin.from('video_upload_reservations').update({ status: 'cancelled' }).eq('lesson_id', id).eq('status', 'reserved');
        throw new ApiError(503, 'TRANSCODE_QUEUE_UNAVAILABLE', 'Video uploaded, but processing could not be queued. Contact the administrator.');
      }
    }
    const { error: reservationCommitError } = await admin.from('video_upload_reservations').update({ status: 'committed' }).eq('lesson_id', id).eq('status', 'reserved');
    if (reservationCommitError) throw new ApiError(503, 'QUOTA_COMMIT_UNAVAILABLE', 'The upload is safe in storage but its quota reservation could not be finalized. Contact the administrator.');
  }
  if (kind === 'video' && durationSeconds && durationSeconds <= settings.max_video_minutes * 60) {
    await admin.from('lesson_videos').update({ duration_seconds: durationSeconds }).eq('lesson_id', id);
    await admin.from('lessons').update({ duration_seconds: durationSeconds }).eq('id', id);
  }
  await audit({ actorId: ctx.user.id, action: 'media.upload_verified', entityType: kind, entityId: id });
  return { status: 'ready' as const };
}

/** Removes every stored object for a lesson (used before deleting the lesson). */
export async function deleteLessonMedia(lessonId: string) {
  const admin = createAdminClient();
  await admin.from('video_upload_reservations').update({ status: 'cancelled' }).eq('lesson_id', lessonId).eq('status', 'reserved');
  const [{ data: v }, { data: r }] = await Promise.all([
    admin.from('lesson_videos').select('object_key, stream_manifest_key').eq('lesson_id', lessonId),
    admin.from('lesson_resources').select('object_key').eq('lesson_id', lessonId),
  ]);
  await Promise.all([...(v ?? []), ...(r ?? [])].map((o) => deleteObject(o.object_key).catch(() => undefined)));
  await Promise.all((v ?? []).map((o) => {
    const key = (o as { stream_manifest_key?: string | null }).stream_manifest_key;
    return key ? deleteObjectsByPrefix(key.slice(0, key.lastIndexOf('/') + 1)).catch(() => undefined) : undefined;
  }));
}

/**
 * Issues a short-lived signed playback URL after re-verifying, in Postgres, that THIS user may
 * access THIS lesson right now. Also enforces concurrent-stream limits and flags account sharing.
 */
export async function issuePlayback(ctx: ApiUser, lessonId: string, sessionId: string, headers: Headers) {
  const secret = serverEnv().PLAYBACK_HMAC_SECRET;
  await enforceRateLimit(`playback:${ctx.user.id}`, 60, 40);

  const { data: allowed } = await ctx.supabase.rpc('can_access_lesson', { p_lesson_id: lessonId });
  if (!allowed) throw new ApiError(403, 'NO_ACCESS', 'You do not have access to this lesson.');

  const admin = createAdminClient();
  const { data: lessonWindow } = await admin.from('lessons').select('availability_starts_at, availability_ends_at, watermark_enabled, seek_allowed').eq('id', lessonId).maybeSingle();
  const now = Date.now();
  if (lessonWindow?.availability_starts_at && now < Date.parse(lessonWindow.availability_starts_at)) throw new ApiError(403, 'LESSON_NOT_OPEN', 'This lesson is not available yet.');
  if (lessonWindow?.availability_ends_at && now >= Date.parse(lessonWindow.availability_ends_at)) throw new ApiError(403, 'LESSON_CLOSED', 'The availability window for this lesson has ended.');
  const { data: video } = await admin.from('lesson_videos').select('object_key, status, processing_status, stream_manifest_key, dash_manifest_key, drm_protected, drm_provider, drm_key_ids, drm_encrypted_keys').eq('lesson_id', lessonId).maybeSingle();
  if (!video || video.status !== 'ready') throw new ApiError(409, 'VIDEO_NOT_READY', 'This video is not available yet.');
  // drm_scheme arrives with migration 0024; read it separately so playback keeps working until it is applied.
  const { data: schemeRow } = await admin.from('lesson_videos').select('drm_scheme').eq('lesson_id', lessonId).maybeSingle();
  if (video.processing_status === 'failed') throw new ApiError(409, 'VIDEO_PROCESSING_FAILED', 'Video processing failed. Please contact the course instructor.');
  if (video.processing_status !== 'ready' || !video.stream_manifest_key || !video.dash_manifest_key) throw new ApiError(409, 'VIDEO_PROCESSING', 'The uploaded video is being converted and protected. Please try again later.');
  const drmKeyIds = Array.isArray(video.drm_key_ids) ? video.drm_key_ids.map((id: unknown) => String(id)) : [];
  const storedKeys = Array.isArray(video.drm_encrypted_keys) ? video.drm_encrypted_keys as { id: string; encrypted_key: string; iv: string }[] : [];
  if (video.drm_protected !== true || video.drm_provider !== 'axinom' || drmKeyIds.length === 0 || storedKeys.length === 0 || storedKeys.length !== drmKeyIds.length || storedKeys.some((key) => !drmKeyIds.includes(key.id)) || drmKeyIds.some((id) => !storedKeys.some((key) => key.id === id))) {
    throw new ApiError(503, 'DRM_NOT_READY', 'This lesson is not protected by the configured DRM service. Playback is disabled until the instructor reprocesses the video.');
  }
  let drm: ReturnType<typeof getAxinomPublicConfig> & { licenseToken: string };
  try { drm = { ...getAxinomPublicConfig(), licenseToken: createAxinomLicenseToken(storedKeys, 300) }; }
  catch { throw new ApiError(503, 'DRM_NOT_CONFIGURED', 'The administrator has not completed the secure DRM configuration.'); }

  const settings = await getSettings();
  const mediaEdgeBaseUrl = serverEnv().MEDIA_EDGE_BASE_URL?.replace(/\/$/, '');
  if (process.env.NODE_ENV === 'production' && !mediaEdgeBaseUrl) {
    // Fail before reserving a concurrency slot. A configuration error must never
    // leave a valid learner session occupying a playback slot.
    throw new ApiError(503, 'MEDIA_EDGE_NOT_CONFIGURED', 'The protected media edge is not configured. Playback is disabled until the scalable private delivery endpoint is deployed.');
  }
  const outputPrefix = video.stream_manifest_key.slice(0, video.stream_manifest_key.lastIndexOf('/') + 1);
  if (mediaEdgeBaseUrl && !new RegExp(`^hls/${lessonId}/[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}/$`, 'i').test(outputPrefix)) {
    throw new ApiError(503, 'MEDIA_OUTPUT_INVALID', 'The protected media output path is invalid. Please reprocess this lesson.');
  }
  const ipHash = hashIp(clientIp(headers), secret);

  const dayAgo = new Date(Date.now() - 86_400_000).toISOString();
  const { data: recent } = await admin.from('playback_sessions').select('ip_hash').eq('user_id', ctx.user.id).gte('last_seen_at', dayAgo).limit(500);
  const distinctIps = new Set([...(recent ?? []).map((r) => r.ip_hash), ipHash]).size;
  if (distinctIps >= settings.sharing_ip_threshold) {
    if (await rateLimit(`sharing:${ctx.user.id}`, 3600, 1)) {
      await audit({ actorId: ctx.user.id, action: 'security.suspicious_sharing', entityType: 'user', entityId: ctx.user.id, metadata: { distinctIps24h: distinctIps } });
    }
    if (settings.sharing_block) throw new ApiError(403, 'SUSPICIOUS_SHARING', 'Playback is blocked pending review.');
  }

  // Serialize reservations in Postgres; a check-then-insert in application code allows
  // concurrent requests to exceed the configured device/session limit.
  const { data: reservation, error: reservationError } = await admin.rpc('reserve_playback_session', {
    p_user_id: ctx.user.id,
    p_lesson_id: lessonId,
    p_session_id: sessionId.toLowerCase(),
    p_ip_hash: ipHash,
    p_max_streams: settings.max_concurrent_streams,
  });
  if (reservationError) throw new ApiError(503, 'PLAYBACK_SESSION_UNAVAILABLE', 'A playback session could not be reserved. Please retry.');
  if (!reservation?.allowed) {
    await audit({ actorId: ctx.user.id, action: 'playback.concurrency_denied', entityType: 'lesson', entityId: lessonId });
    throw new ApiError(429, 'TOO_MANY_STREAMS', 'Too many devices are watching with this account.');
  }
  if (reservation.created) {
    // Only the grant event is logged — never a bearer token or signed URL.
    await audit({ actorId: ctx.user.id, action: 'playback.grant', entityType: 'lesson', entityId: lessonId });
  }

  const ttl = Math.min(settings.signed_url_ttl_seconds, 90);
  // The master manifest is same-origin and re-authorized on every request. The browser never receives the source MP4 key.
  const query = `?sessionId=${encodeURIComponent(sessionId)}`;
  const url = `/api/lessons/${lessonId}/hls/master.m3u8${query}`;
  const dashUrl = `/api/lessons/${lessonId}/hls/manifest.mpd${query}`;
  const mediaToken = mediaEdgeBaseUrl
    ? createMediaEdgeToken({ sub: ctx.user.id, lesson: lessonId, session: sessionId.toLowerCase(), prefix: outputPrefix }, ttl)
    : undefined;
  return { url, dashUrl, mediaEdgeBaseUrl, mediaToken, ttlSeconds: ttl, expiresAt: new Date(Date.now() + ttl * 1000).toISOString(), streamType: 'drm' as const, drm, watermark: settings.watermark_enforced || lessonWindow?.watermark_enabled !== false ? `ID-${watermarkId(ctx.user.id, secret)}` : '', captureDeterrenceEnabled: settings.capture_deterrence_enabled, seekAllowed: lessonWindow?.seek_allowed !== false, pipAllowed: settings.allow_picture_in_picture, drmScheme: (schemeRow as { drm_scheme?: string } | null)?.drm_scheme === 'cenc' ? ('cenc' as const) : ('cbcs' as const) };
}
