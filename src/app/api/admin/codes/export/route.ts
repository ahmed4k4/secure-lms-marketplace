import { NextResponse } from 'next/server';
import { ApiError } from '@/lib/api-error';
import { handle, requireApiUser } from '@/lib/api';
import { createAdminClient } from '@/lib/supabase/admin';
import { audit } from '@/lib/audit';

const cell = (value: unknown) => {
  let text = value == null ? '' : String(value);
  if (/^[=+\-@\t\r]/.test(text)) text = `'${text}`;           // spreadsheet formula injection guard
  return `"${text.replace(/"/g, '""')}"`;
};

/** CSV of access codes (never student data). Requires the entitlements.manage permission. */
export const GET = handle(async (req) => {
  const ctx = await requireApiUser();
  const { data: allowed } = await ctx.supabase.rpc('has_permission', { p_perm: 'entitlements.manage' });
  if (!allowed) throw new ApiError(403, 'FORBIDDEN', 'You do not have permission to export codes.');
  const label = new URL(req.url).searchParams.get('label');
  let query = createAdminClient().from('access_codes').select('code, label, max_redemptions, redeemed_count, access_days, expires_at, is_active, created_at').order('created_at', { ascending: false }).limit(5000);
  if (label) query = query.eq('label', label.slice(0, 120));
  const { data } = await query;
  const header = ['code', 'label', 'max_uses', 'used', 'access_days', 'expires_at', 'active', 'created_at'];
  const lines = [header.join(','), ...(data ?? []).map((r) => [r.code, r.label, r.max_redemptions, r.redeemed_count, r.access_days, r.expires_at, r.is_active, r.created_at].map(cell).join(','))];
  await audit({ actorId: ctx.user.id, action: 'access_codes.exported', metadata: { rows: data?.length ?? 0 } });
  return new NextResponse('\uFEFF' + lines.join('\r\n'), { headers: { 'Content-Type': 'text/csv; charset=utf-8', 'Content-Disposition': 'attachment; filename="access-codes.csv"', 'Cache-Control': 'no-store' } });
});
