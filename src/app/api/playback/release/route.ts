import { z } from 'zod';
import { handle, json, readJson, requireApiUser } from '@/lib/api';
import { createAdminClient } from '@/lib/supabase/admin';
import { enforceRateLimit } from '@/lib/rate-limit';

const schema = z.object({ sessionId: z.string().regex(/^[a-f0-9]{32}$/i) });

/** Frees a playback slot immediately when a tab/player is closed (sent with navigator.sendBeacon on pagehide). Only the owner's session can be released. */
export const POST = handle(async (req) => {
  const ctx = await requireApiUser();
  await enforceRateLimit(`playback-release:${ctx.user.id}`, 60, 30);
  const body = schema.parse(await readJson(req));
  await createAdminClient().from('playback_sessions').delete().eq('session_id', body.sessionId.toLowerCase()).eq('user_id', ctx.user.id);
  return json({ ok: true });
});
