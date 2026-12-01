import Link from 'next/link';
import { requireUser } from '@/lib/auth';
import { getT } from '@/lib/i18n';
import { Alert, Badge, Card, CardBody } from '@/components/ui/primitives';
import { formatDate } from '@/lib/utils';

type Attempt = {
  id: string; score_percent: number; passed: boolean; review_status: 'graded' | 'pending'; created_at: string;
  essay_grades: Record<string, { points: number; feedback: string }> | null;
  quizzes: { title: string; pass_percent: number } | { title: string; pass_percent: number }[] | null;
  courses: { title: string; slug: string } | { title: string; slug: string }[] | null;
};
const one = <T,>(x: T | T[] | null): T | undefined => (Array.isArray(x) ? x[0] : (x ?? undefined));

export default async function ResultsPage() {
  const { supabase, user } = await requireUser('/dashboard/results');
  const { t, locale } = await getT();
  const { data } = await supabase.from('quiz_attempts')
    .select('id, score_percent, passed, review_status, created_at, essay_grades, quizzes(title, pass_percent), courses(title, slug)')
    .eq('user_id', user.id).order('created_at', { ascending: false }).limit(300);
  const attempts = (data ?? []) as unknown as Attempt[];
  const graded = attempts.filter((a) => a.review_status === 'graded');
  const average = graded.length ? Math.round(graded.reduce((n, a) => n + a.score_percent, 0) / graded.length) : null;
  const passedCount = new Set(graded.filter((a) => a.passed).map((a) => one(a.quizzes)?.title)).size;

  return (
    <div className="mx-auto max-w-4xl space-y-6">
      <div><Link href="/dashboard" className="text-sm text-arc underline">← {t('nav.my_learning')}</Link><h1 className="mt-2 text-3xl">{t('results.title')}</h1><p className="mt-1 text-muted-foreground">{t('results.subtitle')}</p></div>
      {attempts.length === 0 ? <Alert>{t('results.empty')}</Alert> : (
        <>
          <ul className="grid grid-cols-3 gap-3">
            {[[t('results.attempts'), attempts.length], [t('results.avg'), average === null ? '—' : `${average}%`], [t('results.passed_quizzes'), passedCount]].map(([label, value]) => (
              <li key={String(label)} className="rounded-lg border border-border bg-card p-3 sm:p-4"><p className="num text-2xl font-semibold" dir="ltr">{value}</p><p className="text-xs text-muted-foreground">{label}</p></li>
            ))}
          </ul>
          <div className="space-y-3">
            {attempts.map((a) => {
              const quiz = one(a.quizzes); const course = one(a.courses);
              const feedback = Object.values(a.essay_grades ?? {}).map((g) => g.feedback).filter(Boolean);
              return (
                <Card key={a.id}><CardBody className="space-y-2">
                  <div className="flex flex-wrap items-center gap-x-3 gap-y-1">
                    <h2 className="text-base font-semibold">{quiz?.title}</h2>
                    {a.review_status === 'pending' ? <Badge tone="warn">{t('results.pending')}</Badge> : <Badge tone={a.passed ? 'success' : 'danger'}>{a.passed ? t('quiz.passed') : t('quiz.failed')}</Badge>}
                    <span className="ms-auto text-xs text-muted-foreground">{formatDate(a.created_at, locale)}</span>
                  </div>
                  <p className="text-sm text-muted-foreground">{course ? <Link href={`/courses/${course.slug}`} className="underline">{course.title}</Link> : null}</p>
                  {a.review_status === 'graded' && (
                    <div className="flex items-center gap-3">
                      <div className="h-2 flex-1 overflow-hidden rounded-full bg-muted" role="img" aria-label={`${a.score_percent}%`}><div className={`h-full ${a.passed ? 'bg-success' : 'bg-warn'}`} style={{ width: `${a.score_percent}%` }} /></div>
                      <span className="num text-sm font-semibold" dir="ltr">{a.score_percent}% / {one(a.quizzes)?.pass_percent}%</span>
                    </div>
                  )}
                  {feedback.length > 0 && <div className="rounded-md bg-muted p-3 text-sm"><p className="mb-1 text-xs font-semibold text-muted-foreground">{t('results.feedback')}</p>{feedback.map((f, i) => <p key={i} dir="auto" className="whitespace-pre-wrap">{f}</p>)}</div>}
                </CardBody></Card>
              );
            })}
          </div>
        </>
      )}
    </div>
  );
}
