'use client';
import { KeyRound } from 'lucide-react';
import { redeemAccessCodeAction } from '@/actions/codes';
import { ActionForm } from '@/components/action-form';
import { Input } from '@/components/ui/primitives';
import { useT } from '@/lib/i18n/provider';

/** Student-facing box to activate a subscription code. Works on any page (dashboard, course page). */
export function RedeemCode({ compact = false }: { compact?: boolean }) {
  const { t } = useT();
  return (
    <div className={`rounded-lg border border-border bg-card ${compact ? 'p-4' : 'p-5'}`}>
      <div className="mb-3 flex items-center gap-3">
        <span className="grid h-10 w-10 place-items-center rounded-lg bg-arc/10 text-arc"><KeyRound className="h-5 w-5" strokeWidth={1.75} /></span>
        <div><h2 className="text-base font-semibold">{t('redeem.title')}</h2><p className="text-xs text-muted-foreground">{t('redeem.hint')}</p></div>
      </div>
      <ActionForm action={redeemAccessCodeAction} submitLabel={t('redeem.button')} resetOnSuccess className="flex flex-col gap-3 sm:flex-row sm:items-start">
        <Input name="code" required maxLength={60} dir="ltr" autoComplete="off" autoCapitalize="characters" spellCheck={false} placeholder={t('redeem.placeholder')} aria-label={t('redeem.title')} className="font-mono uppercase tracking-wider sm:flex-1" />
      </ActionForm>
    </div>
  );
}
