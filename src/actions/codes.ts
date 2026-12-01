'use server';
import { randomInt } from 'node:crypto';
import { headers } from 'next/headers';
import { revalidatePath } from 'next/cache';
import { z } from 'zod';
import { requireUser, requirePermission } from '@/lib/auth';
import { audit } from '@/lib/audit';
import { getT } from '@/lib/i18n';
import { rateLimit } from '@/lib/rate-limit';
import { clientIp } from '@/lib/security';
import { parseForm, type ActionState } from '@/lib/validation';
import { fail } from './helpers';

// No 0/O/1/I/L: codes are typed by hand from a screenshot or a printed card.
const ALPHABET = 'ABCDEFGHJKMNPQRSTUVWXYZ23456789';
function randomCode(prefix: string): string {
  const part = () => Array.from({ length: 4 }, () => ALPHABET[randomInt(ALPHABET.length)]).join('');
  return `${prefix ? `${prefix}-` : ''}${part()}-${part()}-${part()}`;
}
const optionalInt = (min: number, max: number) => z.preprocess((v) => (v === '' || v == null ? undefined : v), z.coerce.number().int().min(min).max(max).optional());

const createSchema = z.object({
  mode: z.enum(['generate', 'custom']),
  customCode: z.string().trim().toUpperCase().regex(/^[A-Z0-9][A-Z0-9-]{3,39}$/).optional().or(z.literal('')),
  quantity: z.preprocess((v) => (v === '' || v == null ? 1 : v), z.coerce.number().int().min(1).max(500)),
  prefix: z.string().trim().toUpperCase().regex(/^[A-Z0-9]{0,10}$/).optional().or(z.literal('')),
  label: z.string().trim().max(120).optional(),
  maxRedemptions: optionalInt(1, 100000),
  accessDays: optionalInt(1, 3650),
  expiresAt: z.string().optional(),
});

/** Creates one custom code or a batch of random codes, all unlocking the chosen courses. */
export async function createAccessCodesAction(_: ActionState, formData: FormData): Promise<ActionState> {
  const { admin, user } = await requirePermission('entitlements.manage');
  const { t } = await getT();
  const parsed = parseForm(createSchema, formData);
  if (!parsed.ok) return fail('err.invalid_input');
  const d = parsed.data;
  const courseIds = formData.getAll('courseId').map(String).filter((v) => z.string().uuid().safeParse(v).success);
  if (!courseIds.length) return fail('codes.err_courses');
  const { data: valid } = await admin.from('courses').select('id').in('id', courseIds).eq('status', 'published');
  const courses = (valid ?? []).map((c: { id: string }) => c.id);
  if (!courses.length) return fail('codes.err_courses');
  let expiresAt: string | null = null;
  if (d.expiresAt) { const ts = Date.parse(d.expiresAt); if (!Number.isFinite(ts) || ts <= Date.now()) return fail('err.invalid_input'); expiresAt = new Date(ts).toISOString(); }

  const wanted = d.mode === 'custom' ? [d.customCode || ''] : Array.from({ length: d.quantity }, () => randomCode(d.prefix || ''));
  if (d.mode === 'custom' && !wanted[0]) return fail('err.invalid_input');
  const rows = wanted.map((code) => ({ code, label: d.label || null, max_redemptions: d.maxRedemptions ?? null, access_days: d.accessDays ?? null, expires_at: expiresAt, created_by: user.id }));
  const { data: inserted, error } = await admin.from('access_codes').insert(rows).select('id');
  if (error) return fail(error.code === '23505' ? 'codes.err_exists' : 'err.generic');
  const links = (inserted ?? []).flatMap((c: { id: string }) => courses.map((course_id) => ({ code_id: c.id, course_id })));
  const { error: linkError } = await admin.from('access_code_courses').insert(links);
  if (linkError) {
    await admin.from('access_codes').delete().in('id', (inserted ?? []).map((c: { id: string }) => c.id));
    return fail('err.generic');
  }
  await audit({ actorId: user.id, action: 'access_codes.created', metadata: { count: rows.length, courses: courses.length, label: d.label ?? null } });
  revalidatePath('/admin/codes');
  return { ok: true, message: t('codes.created_n', { n: rows.length }) };
}

export async function setAccessCodeActiveAction(id: string, active: boolean): Promise<void> {
  const { admin, user } = await requirePermission('entitlements.manage');
  if (!z.string().uuid().safeParse(id).success) return;
  await admin.from('access_codes').update({ is_active: active }).eq('id', id);
  await audit({ actorId: user.id, action: active ? 'access_codes.enabled' : 'access_codes.disabled', entityType: 'access_code', entityId: id });
  revalidatePath('/admin/codes');
}

/** Deleting a code never removes access already granted to students. */
export async function deleteAccessCodeAction(id: string): Promise<void> {
  const { admin, user } = await requirePermission('entitlements.manage');
  if (!z.string().uuid().safeParse(id).success) return;
  await admin.from('access_codes').delete().eq('id', id);
  await audit({ actorId: user.id, action: 'access_codes.deleted', entityType: 'access_code', entityId: id });
  revalidatePath('/admin/codes');
}

const REDEEM_ERRORS: Record<string, Parameters<Awaited<ReturnType<typeof getT>>['t']>[0]> = {
  code_expired: 'redeem.err_expired', code_already_used: 'redeem.err_used', code_exhausted: 'redeem.err_exhausted', code_no_courses: 'redeem.err_no_courses',
};

/** Student redeems a code. The Postgres function does the validation atomically; this adds throttling against code guessing. */
export async function redeemAccessCodeAction(_: ActionState, formData: FormData): Promise<ActionState> {
  const { supabase, user } = await requireUser('/dashboard');
  const { t } = await getT();
  const code = String(formData.get('code') ?? '').slice(0, 60);
  if (!code.trim()) return fail('redeem.err_invalid');
  try {
    const ip = clientIp(await headers());
    // Per account AND per network address: free accounts must not multiply the number of guesses.
    if (!(await rateLimit(`redeem:${user.id}`, 600, 8)) || !(await rateLimit(`redeem-ip:${ip}`, 600, 40))) return fail('redeem.err_rate');
  } catch (e) { console.error('[redeem] limiter unavailable', (e as Error).message); }
  const { data, error } = await supabase.rpc('redeem_access_code', { p_code: code });
  if (error) {
    const key = Object.keys(REDEEM_ERRORS).find((k) => error.message.includes(k));
    await audit({ actorId: user.id, action: 'access_codes.redeem_failed', metadata: { reason: key ?? 'invalid' } });
    return fail(key ? REDEEM_ERRORS[key]! : 'redeem.err_invalid');
  }
  const titles = ((data as { courses?: { title: string }[] } | null)?.courses ?? []).map((c) => c.title).join('، ');
  await audit({ actorId: user.id, action: 'access_codes.redeemed' });
  revalidatePath('/dashboard');
  return { ok: true, message: t('redeem.success', { courses: titles }) };
}
