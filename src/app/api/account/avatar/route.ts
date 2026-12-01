import { randomUUID } from 'node:crypto';
import type { NextRequest } from 'next/server';
import { ApiError, handle, readBoundedFormData, requireApiUser } from '@/lib/api';
import { enforceRateLimit } from '@/lib/rate-limit';
import { deleteCoverObject, ownAvatarObjectKey, uploadCoverObject } from '@/lib/r2';
import { COVER_TYPES, sniffCover } from '@/lib/media-rules';

export const runtime = 'nodejs';
const MAX_BYTES = 5 * 1024 * 1024;

export const POST = handle(async (request: NextRequest) => {
  const { supabase, user } = await requireApiUser();
  await enforceRateLimit(`avatar:${user.id}`, 3600, 12);
  const form = await readBoundedFormData(request, MAX_BYTES + 128 * 1024);
  const file = form.get('avatar');
  if (!(file instanceof File) || file.size < 1 || file.size > MAX_BYTES) throw new ApiError(413, 'AVATAR_TOO_LARGE', 'Avatar images must be between 1 byte and 5 MB.');
  const extension = COVER_TYPES[file.type];
  if (!extension) throw new ApiError(415, 'AVATAR_TYPE_NOT_ALLOWED', 'Use a JPG, PNG, or WebP image.');
  const bytes = new Uint8Array(await file.arrayBuffer());
  if (sniffCover(bytes) !== extension) throw new ApiError(415, 'AVATAR_CONTENT_MISMATCH', 'The selected image content does not match its file type.');
  const { data: previousProfile, error: previousError } = await supabase.from('profiles').select('avatar_url').eq('id', user.id).maybeSingle();
  if (previousError || !previousProfile) throw new ApiError(503, 'AVATAR_PROFILE_LOOKUP_FAILED', 'Could not safely update the profile photo.');
  const key = `avatars/${user.id}/${randomUUID()}.${extension}`;
  const uploaded = await uploadCoverObject({ key, bytes, contentType: file.type });
  const { error } = await supabase.from('profiles').update({ avatar_url: uploaded.publicUrl }).eq('id', user.id);
  if (error) {
    await deleteCoverObject(key).catch(() => undefined);
    throw new ApiError(500, 'AVATAR_PROFILE_UPDATE_FAILED', 'The profile photo could not be saved.');
  }
  const previousKey = ownAvatarObjectKey(previousProfile.avatar_url, user.id);
  if (previousKey && previousKey !== key) await deleteCoverObject(previousKey).catch((cleanupError) => console.warn('[avatar:cleanup]', cleanupError instanceof Error ? cleanupError.message : 'old avatar cleanup failed'));
  return Response.redirect(new URL('/account?avatar=updated', request.url), 303);
});
