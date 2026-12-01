import Link from 'next/link';
import { Download } from 'lucide-react';
import { requirePermission } from '@/lib/auth';
import { getT } from '@/lib/i18n';
import { createAccessCodesAction, deleteAccessCodeAction, setAccessCodeActiveAction } from '@/actions/codes';
import { ActionForm, Field } from '@/components/action-form';
import { ConfirmSubmit } from '@/components/form-bits';
import { Button } from '@/components/ui/button';
import { Badge, Card, CardBody, CardHeader, Input, Select } from '@/components/ui/primitives';
import { formatDate } from '@/lib/utils';

type CodeRow = {
  id: string; code: string; label: string | null; max_redemptions: number | null; redeemed_count: number; access_days: number | null;
  expires_at: string | null; is_active: boolean; created_at: string;
  access_code_courses: { courses: { title: string } | { title: string }[] | null }[];
};
const one = <T,>(x: T | T[] | null | undefined): T | undefined => (Array.isArray(x) ? x[0] : (x ?? undefined));

export default async function AdminCodes() {
  const { admin } = await requirePermission('entitlements.manage');
  const { t, locale } = await getT();
  const [{ data: courses }, { data: codeRows }] = await Promise.all([
    admin.from('courses').select('id, title').eq('status', 'published').order('title').limit(500),
    admin.from('access_codes').select('id, code, label, max_redemptions, redeemed_count, access_days, expires_at, is_active, created_at, access_code_courses(courses(title))').order('created_at', { ascending: false }).limit(200),
  ]);
  const codes = (codeRows ?? []) as unknown as CodeRow[];
  const ids = codes.map((c) => c.id);
  const { data: redemptions } = ids.length
    ? await admin.from('access_code_redemptions').select('code_id, user_id, redeemed_at, profiles:user_id(full_name)').in('code_id', ids).order('redeemed_at', { ascending: false }).limit(3000)
    : { data: [] as never[] };
  const userIds = [...new Set((redemptions ?? []).map((r: { user_id: string }) => r.user_id))];
  const { data: emails } = userIds.length ? await admin.rpc('user_emails', { p_ids: userIds }) : { data: [] as { id: string; email: string }[] };
  const emailOf = new Map((emails ?? []).map((e: { id: string; email: string }) => [e.id, e.email]));
  const byCode = new Map<string, { user_id: string; redeemed_at: string; profiles: { full_name: string } | { full_name: string }[] | null }[]>();
  for (const r of (redemptions ?? []) as { code_id: string; user_id: string; redeemed_at: string; profiles: { full_name: string } | { full_name: string }[] | null }[]) {
    byCode.set(r.code_id, [...(byCode.get(r.code_id) ?? []), r]);
  }
  const labels = [...new Set(codes.map((c) => c.label).filter(Boolean))] as string[];

  const statusOf = (c: CodeRow) => {
    if (!c.is_active) return { tone: 'danger' as const, label: t('codes.status_disabled') };
    if (c.expires_at && Date.parse(c.expires_at) <= Date.now()) return { tone: 'warn' as const, label: t('codes.status_expired') };
    if (c.max_redemptions !== null && c.redeemed_count >= c.max_redemptions) return { tone: 'neutral' as const, label: t('codes.status_exhausted') };
    return { tone: 'success' as const, label: t('codes.status_active') };
  };

  return (
    <div className="space-y-6">
      <div className="flex flex-wrap items-end justify-between gap-3">
        <div><h1 className="text-3xl">{t('codes.title')}</h1><p className="mt-1 text-muted-foreground">{t('codes.subtitle')}</p></div>
        <Link href="/api/admin/codes/export" prefetch={false} className="inline-flex items-center gap-2 rounded-full border border-border px-4 py-2 text-sm font-semibold hover:bg-steel"><Download className="h-4 w-4" />{t('codes.export')}</Link>
      </div>

      <Card><CardHeader><h2 className="text-lg">{t('codes.create')}</h2></CardHeader><CardBody>
        <ActionForm action={createAccessCodesAction} submitLabel={t('codes.create')} resetOnSuccess className="grid gap-4 sm:grid-cols-2">
          <Field label={t('codes.mode')} htmlFor="c-mode"><Select id="c-mode" name="mode" defaultValue="generate"><option value="generate">{t('codes.mode_generate')}</option><option value="custom">{t('codes.mode_custom')}</option></Select></Field>
          <Field label={t('codes.label')} htmlFor="c-label"><Input id="c-label" name="label" maxLength={120} /></Field>
          <Field label={t('codes.quantity')} htmlFor="c-qty"><Input id="c-qty" name="quantity" type="number" min="1" max="500" defaultValue="1" dir="ltr" /></Field>
          <Field label={t('codes.prefix')} htmlFor="c-prefix"><Input id="c-prefix" name="prefix" maxLength={10} dir="ltr" placeholder="ARC" /></Field>
          <Field label={t('codes.custom_code')} htmlFor="c-custom"><Input id="c-custom" name="customCode" maxLength={40} dir="ltr" placeholder="WELCOME-2026" /></Field>
          <Field label={t('codes.max_uses')} htmlFor="c-max"><Input id="c-max" name="maxRedemptions" type="number" min="1" dir="ltr" /></Field>
          <Field label={t('codes.access_days')} htmlFor="c-days"><Input id="c-days" name="accessDays" type="number" min="1" dir="ltr" /></Field>
          <Field label={t('codes.expires')} htmlFor="c-exp"><Input id="c-exp" name="expiresAt" type="datetime-local" dir="ltr" /></Field>
          <fieldset className="sm:col-span-2">
            <legend className="mb-2 text-sm font-semibold">{t('codes.courses')}</legend>
            <div className="grid max-h-56 gap-1 overflow-y-auto rounded-lg border border-border p-2 sm:grid-cols-2">
              {(courses ?? []).map((c) => <label key={c.id} className="flex items-center gap-2 rounded-md px-2 py-1.5 text-sm hover:bg-steel"><input type="checkbox" name="courseId" value={c.id} />{c.title}</label>)}
            </div>
          </fieldset>
        </ActionForm>
      </CardBody></Card>

      {codes.length === 0 ? <p className="text-muted-foreground">{t('codes.none')}</p> : (
        <div className="space-y-3">
          {labels.length > 0 && <p className="text-xs text-muted-foreground">{labels.slice(0, 8).map((l) => <Link key={l} prefetch={false} href={`/api/admin/codes/export?label=${encodeURIComponent(l)}`} className="me-3 underline">{l}</Link>)}</p>}
          {codes.map((c) => {
            const st = statusOf(c);
            const used = byCode.get(c.id) ?? [];
            const titles = c.access_code_courses.map((l) => one(l.courses)?.title).filter(Boolean).join('، ');
            return (
              <Card key={c.id}><CardBody className="space-y-3">
                <div className="flex flex-wrap items-center gap-x-4 gap-y-2">
                  <code dir="ltr" className="rounded-md bg-muted px-3 py-1.5 font-mono text-sm font-semibold tracking-wider">{c.code}</code>
                  <Badge tone={st.tone}>{st.label}</Badge>
                  <span className="text-sm text-muted-foreground">{t('codes.used')}: <span className="num font-semibold text-foreground">{c.redeemed_count}</span> / {c.max_redemptions ?? t('codes.unlimited')}</span>
                  <span className="text-sm text-muted-foreground">{c.access_days ? `${c.access_days} ${locale === 'ar' ? 'يوم' : 'days'}` : t('codes.lifetime')}</span>
                  {c.expires_at && <span className="text-sm text-muted-foreground">{t('codes.expires')}: {formatDate(c.expires_at, locale)}</span>}
                  <span className="ms-auto flex gap-2">
                    <form action={setAccessCodeActiveAction.bind(null, c.id, !c.is_active)}><Button size="sm" variant="outline" type="submit">{c.is_active ? t('codes.disable') : t('codes.enable')}</Button></form>
                    <form action={deleteAccessCodeAction.bind(null, c.id)}><ConfirmSubmit size="sm" variant="outline" message={t('codes.confirm_delete')}>{t('codes.delete')}</ConfirmSubmit></form>
                  </span>
                </div>
                <p className="text-sm text-muted-foreground">{c.label ? `${c.label} · ` : ''}{titles}</p>
                <details className="text-sm">
                  <summary className="cursor-pointer font-semibold text-arc">{t('codes.redemptions')} ({used.length})</summary>
                  {used.length === 0 ? <p className="mt-2 text-muted-foreground">{t('codes.nobody')}</p> : (
                    <div className="mt-2 overflow-x-auto"><table className="w-full text-sm"><tbody>{used.map((r) => (
                      <tr key={r.user_id} className="border-t border-border"><td className="p-2">{one(r.profiles)?.full_name}</td><td className="p-2" dir="ltr">{String(emailOf.get(r.user_id) ?? '')}</td><td className="p-2">{formatDate(r.redeemed_at, locale)}</td></tr>
                    ))}</tbody></table></div>
                  )}
                </details>
              </CardBody></Card>
            );
          })}
        </div>
      )}
    </div>
  );
}
