'use client';
import { useState } from 'react';
import { Input, Select } from '@/components/ui/primitives';
import { useT } from '@/lib/i18n/provider';

/** Question editor fields: multiple choice (with answer key) or essay (graded by hand). */
export function QuestionFields({ id }: { id: string }) {
  const { t } = useT();
  const [kind, setKind] = useState<'mcq' | 'essay'>('mcq');
  const label = 'space-y-1 text-sm font-medium';
  return (
    <>
      <label className={label}>{t('instr.question')}<Input name="prompt" required maxLength={1000} /></label>
      <div className="grid gap-3 sm:grid-cols-2">
        <label className={label}>{t('quiz.kind')}
          <Select name="kind" value={kind} onChange={(e) => setKind(e.target.value === 'essay' ? 'essay' : 'mcq')}>
            <option value="mcq">{t('quiz.kind_mcq')}</option><option value="essay">{t('quiz.kind_essay')}</option>
          </Select>
        </label>
        <label className={label}>{t('quiz.points')}<Input name="points" type="number" min={1} max={100} defaultValue={1} dir="ltr" /></label>
      </div>
      {kind === 'mcq' ? (
        <>
          <div className="grid gap-2 sm:grid-cols-2">
            {[1, 2, 3, 4].map((n) => <Input key={n} name={`option${n}`} required={n <= 2} placeholder={`${t('instr.option')} ${n}${n > 2 ? ` (${t('instr.optional')})` : ''}`} aria-label={`${t('instr.option')} ${n}`} maxLength={300} />)}
          </div>
          <label className={label}>{t('instr.correct')}
            <Select id={`c-${id}`} name="correct">{[1, 2, 3, 4].map((n) => <option key={n} value={n}>{t('instr.option')} {n}</option>)}</Select>
          </label>
          <label className={label}>{t('instr.explanation')}<Input name="explanation" maxLength={1000} /></label>
        </>
      ) : <p className="text-xs text-muted-foreground">{t('quiz.essay_hint')}</p>}
    </>
  );
}
