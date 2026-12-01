import { describe, it, expect, beforeAll } from 'vitest';
import type { PGlite } from '@electric-sql/pglite';
import { createDb, as, asService } from './harness';

let db: PGlite;
const id = (n: number) => `00000000-0000-4000-8000-${String(n).padStart(12, '0')}`;
const ADMIN = id(1), TEACHER = id(2), OTHER_T = id(3), S1 = id(4), S2 = id(5);
const C_CODE = id(100), C_SEQ = id(101), C_FREE = id(102);
const SEC1 = id(200), SEC2 = id(201);
const L1 = id(300), L2 = id(301), L3 = id(302);
const QUIZ1 = id(400), QMC = id(401);
const q = <T = Record<string, unknown>>(sql: string, params?: unknown[]) => db.query<T>(sql, params);

beforeAll(async () => {
  db = await createDb();
  for (const [i, e] of [[1, 'admin'], [2, 'teacher'], [3, 'other'], [4, 's1'], [5, 's2']] as const) {
    await q(`insert into auth.users (id, email, raw_user_meta_data) values ($1,$2,$3)`, [id(i), `${e}@example.test`, JSON.stringify({ full_name: e })]);
  }
  await q(`update user_roles set role_id = (select id from roles where key='super_admin') where user_id=$1`, [ADMIN]);
  for (const u of [TEACHER, OTHER_T]) {
    await q(`update user_roles set role_id = (select id from roles where key='instructor') where user_id=$1`, [u]);
    await q(`insert into instructor_profiles (user_id, headline) values ($1,'T')`, [u]);
  }
  await q(`insert into courses (id, slug, title, status, access_type, created_by, published_at, requires_access_code) values
    ($1,'code-course','Code course','published','paid',$4,now(),true),
    ($2,'seq-course','Sequential course','published','free',$4,now(),false),
    ($3,'free-course','Free course','published','free',$4,now(),false)`, [C_CODE, C_SEQ, C_FREE, TEACHER]);
  await q(`update courses set sequential_unlock = true where id=$1`, [C_SEQ]);
  await q(`insert into sections (id, course_id, title, position) values ($1,$3,'One',0), ($2,$3,'Two',1)`, [SEC1, SEC2, C_SEQ]);
  await q(`insert into lessons (id, section_id, title, position) values ($1,$4,'L1',0), ($2,$4,'L1b',1), ($3,$5,'L2',0)`, [L1, L2, L3, SEC1, SEC2]);
  await q(`insert into quizzes (id, course_id, lesson_id, title, pass_percent, is_published) values ($1,$2,$3,'Quiz after L1',50,true)`, [QUIZ1, C_SEQ, L1]);
  await q(`insert into questions (id, quiz_id, prompt, options, position, kind, points) values ($1,$2,'2+2?','[{"id":"a","text":"3"},{"id":"b","text":"4"}]',0,'mcq',1)`, [QMC, QUIZ1]);
});

describe('access codes', () => {
  let code: string;
  beforeAll(async () => {
    code = 'WELCOME-2026';
    await asService(db, async (x) => {
      const [row] = await x<{ id: string }>(`insert into access_codes (code, label, max_redemptions, access_days) values ($1,'t',2,30) returning id`, [code]);
      await x(`insert into access_code_courses (code_id, course_id) values ($1,$2)`, [row.id, C_CODE]);
      await x(`insert into access_codes (code, max_redemptions) values ('EXPIRED-1', 1)`);
      await x(`update access_codes set expires_at = now() - interval '1 day' where code='EXPIRED-1'`);
      const [off] = await x<{ id: string }>(`insert into access_codes (code, is_active) values ('DISABLED-1', false) returning id`);
      await x(`insert into access_code_courses (code_id, course_id) values ($1,$2)`, [off.id, C_CODE]);
    });
  });
  it('clients can never read or write codes directly', async () => {
    await expect(as(db, { sub: S1 }, (x) => x(`select * from access_codes`))).rejects.toThrow(/permission denied/i);
    await expect(as(db, { sub: ADMIN }, (x) => x(`insert into access_codes (code) values ('HACK-1234')`))).rejects.toThrow(/permission denied/i);
  });
  it('an open-enrolment request cannot bypass a code-required course', async () => {
    await expect(as(db, { sub: S1 }, (x) => x(`select enroll_free_course($1)`, [C_CODE]))).rejects.toThrow(/course_not_free_or_unavailable/);
  });
  it('redeems a valid code (case/space-insensitive) and grants a time-limited entitlement', async () => {
    const out = await as(db, { sub: S1 }, async (x) => {
      const r = await x<{ r: { courses: { slug: string }[] } }>(`select redeem_access_code($1) as r`, [' welcome-2026 ']);
      const access = await x<{ a: boolean }>(`select has_course_access($1) as a`, [C_CODE]);
      const ent = await x<{ source: string; expires_at: string | null }>(`select source, expires_at from entitlements where user_id=$1 and course_id=$2`, [S1, C_CODE]);
      return { slugs: r[0].r.courses.map((c) => c.slug), access: access[0].a, ent: ent[0] };
    }, { commit: true });
    expect(out.slugs).toEqual(['code-course']);
    expect(out.access).toBe(true);
    expect(out.ent.source).toBe('coupon');
    expect(out.ent.expires_at).not.toBeNull();
  });
  it('rejects reuse by the same student, expired, disabled and unknown codes', async () => {
    await expect(as(db, { sub: S1 }, (x) => x(`select redeem_access_code('WELCOME-2026')`))).rejects.toThrow(/code_already_used/);
    await expect(as(db, { sub: S2 }, (x) => x(`select redeem_access_code('EXPIRED-1')`))).rejects.toThrow(/code_expired/);
    await expect(as(db, { sub: S2 }, (x) => x(`select redeem_access_code('DISABLED-1')`))).rejects.toThrow(/code_invalid/);
    await expect(as(db, { sub: S2 }, (x) => x(`select redeem_access_code('NO-SUCH-CODE')`))).rejects.toThrow(/code_invalid/);
    await expect(as(db, { sub: S2 }, (x) => x(`select redeem_access_code('bad code!!')`))).rejects.toThrow(/code_invalid/);
  });
  it('stops at max_redemptions and counts exactly', async () => {
    await as(db, { sub: S2 }, (x) => x(`select redeem_access_code('WELCOME-2026')`), { commit: true });
    await expect(as(db, { sub: OTHER_T }, (x) => x(`select redeem_access_code('WELCOME-2026')`))).rejects.toThrow(/code_exhausted/);
    const [row] = await q<{ redeemed_count: number }>(`select redeemed_count from access_codes where code='WELCOME-2026'`).then((r) => r.rows);
    expect(row.redeemed_count).toBe(2);
  });
});

describe('chapters and moments', () => {
  it('the course owner manages markers; students of the course can read; outsiders and other teachers cannot write', async () => {
    await as(db, { sub: TEACHER }, (x) => x(`insert into lesson_markers (lesson_id, kind, title, start_seconds) values ($1,'chapter','Intro',0), ($1,'moment','Key formula',95)`, [L1]), { commit: true });
    const own = await as(db, { sub: TEACHER }, (x) => x<{ n: number }>(`select count(*)::int as n from lesson_markers where lesson_id=$1`, [L1]));
    expect(own[0].n).toBe(2);
    await expect(as(db, { sub: OTHER_T }, (x) => x(`insert into lesson_markers (lesson_id, kind, title, start_seconds) values ($1,'chapter','Evil',5)`, [L1]))).rejects.toThrow();
    await expect(as(db, { sub: S2 }, (x) => x(`insert into lesson_markers (lesson_id, kind, title, start_seconds) values ($1,'chapter','Evil',5)`, [L1]))).rejects.toThrow();
    const stranger = await as(db, { sub: OTHER_T }, (x) => x<{ n: number }>(`select count(*)::int as n from lesson_markers`));
    expect(stranger[0].n).toBe(0);
  });
  it('rejects duplicate timestamps and out-of-range values', async () => {
    await expect(as(db, { sub: TEACHER }, (x) => x(`insert into lesson_markers (lesson_id, kind, title, start_seconds) values ($1,'chapter','Dup',0)`, [L1]))).rejects.toThrow(/duplicate|unique/i);
    await expect(as(db, { sub: TEACHER }, (x) => x(`insert into lesson_markers (lesson_id, kind, title, start_seconds) values ($1,'chapter','Neg',-1)`, [L1]))).rejects.toThrow();
  });
});

describe('sequential unlock behind quizzes', () => {
  beforeAll(async () => {
    await as(db, { sub: S1 }, (x) => x(`select enroll_free_course($1)`, [C_SEQ]), { commit: true });
    await asService(db, async (x) => {
      await x(`insert into question_keys (question_id, correct_option_id, explanation) values ($1,'b','four')`, [QMC]);
    });
  });
  it('locks later lessons until the earlier lesson quiz is passed, and tells which quiz unlocks it', async () => {
    const before = await as(db, { sub: S1 }, async (x) => ({
      l1: (await x<{ a: boolean }>(`select can_access_lesson($1) as a`, [L1]))[0].a,
      l2: (await x<{ a: boolean }>(`select can_access_lesson($1) as a`, [L2]))[0].a,
      l3: (await x<{ a: boolean }>(`select can_access_lesson($1) as a`, [L3]))[0].a,
      locks: await x<{ lesson_id: string; quiz_id: string }>(`select lesson_id, quiz_id from course_locked_lessons($1) order by lesson_id`, [C_SEQ]),
    }));
    expect(before.l1).toBe(true);
    expect(before.l2).toBe(false);
    expect(before.l3).toBe(false);
    expect(before.locks.map((l) => l.quiz_id)).toEqual([QUIZ1, QUIZ1]);
  });
  it('a failed attempt keeps it locked; a passing attempt unlocks it; the owner is never locked', async () => {
    await as(db, { sub: S1 }, (x) => x(`select submit_quiz_attempt($1, $2::jsonb)`, [QUIZ1, JSON.stringify({ [QMC]: 'a' })]), { commit: true });
    expect((await as(db, { sub: S1 }, (x) => x<{ a: boolean }>(`select can_access_lesson($1) as a`, [L2])))[0].a).toBe(false);
    await as(db, { sub: S1 }, (x) => x(`select submit_quiz_attempt($1, $2::jsonb)`, [QUIZ1, JSON.stringify({ [QMC]: 'b' })]), { commit: true });
    const after = await as(db, { sub: S1 }, async (x) => ({
      l2: (await x<{ a: boolean }>(`select can_access_lesson($1) as a`, [L2]))[0].a,
      l3: (await x<{ a: boolean }>(`select can_access_lesson($1) as a`, [L3]))[0].a,
      locks: (await x(`select * from course_locked_lessons($1)`, [C_SEQ])).length,
    }));
    expect(after).toEqual({ l2: true, l3: true, locks: 0 });
    expect((await as(db, { sub: TEACHER }, (x) => x<{ a: boolean }>(`select can_access_lesson($1) as a`, [L3])))[0].a).toBe(true);
  });
  it('another student who has not passed stays locked (progress is per student)', async () => {
    await as(db, { sub: S2 }, (x) => x(`select enroll_free_course($1)`, [C_SEQ]), { commit: true });
    expect((await as(db, { sub: S2 }, (x) => x<{ a: boolean }>(`select can_access_lesson($1) as a`, [L3])))[0].a).toBe(false);
  });
});

describe('essay questions', () => {
  const QUIZ2 = id(410), QM = id(411), QE = id(412);
  beforeAll(async () => {
    await q(`insert into quizzes (id, course_id, lesson_id, title, pass_percent, is_published) values ($1,$2,null,'Mixed quiz',60,true)`, [QUIZ2, C_FREE]);
    await q(`insert into questions (id, quiz_id, prompt, options, position, kind, points) values
      ($1,$3,'Pick b','[{"id":"a","text":"x"},{"id":"b","text":"y"}]',0,'mcq',1),
      ($2,$3,'Explain in your words','[]',1,'essay',3)`, [QM, QE, QUIZ2]);
    await q(`insert into question_keys (question_id, correct_option_id, explanation) values ($1,'b','because')`, [QM]);
    await as(db, { sub: S1 }, (x) => x(`select enroll_free_course($1)`, [C_FREE]), { commit: true });
  });
  it('an essay question cannot carry options and an MCQ must have them', async () => {
    await expect(q(`insert into questions (quiz_id, prompt, options, kind) values ($1,'bad','[{"id":"a"},{"id":"b"}]','essay')`, [QUIZ2])).rejects.toThrow(/questions_options_check|check/i);
    await expect(q(`insert into questions (quiz_id, prompt, options, kind) values ($1,'bad','[]','mcq')`, [QUIZ2])).rejects.toThrow(/questions_options_check|check/i);
  });
  it('submission with an essay is pending (not passed) until an instructor grades it', async () => {
    const out = await as(db, { sub: S1 }, (x) => x<{ r: { review_status: string; passed: boolean; score_percent: number } }>(`select submit_quiz_attempt($1,$2::jsonb) as r`, [QUIZ2, JSON.stringify({ [QM]: 'b', [QE]: 'My explanation' })]), { commit: true });
    expect(out[0].r.review_status).toBe('pending');
    expect(out[0].r.passed).toBe(false);
    expect(out[0].r.score_percent).toBe(25); // 1 of 4 points so far
  });
  it('only the course owner can grade; points are bounded; grading computes the final result', async () => {
    const [att] = await q<{ id: string }>(`select id from quiz_attempts where quiz_id=$1 and user_id=$2`, [QUIZ2, S1]).then((r) => r.rows);
    await expect(as(db, { sub: S1 }, (x) => x(`select grade_quiz_attempt($1,$2::jsonb)`, [att.id, JSON.stringify({ [QE]: { points: 3 } })]))).rejects.toThrow(/forbidden/);
    await expect(as(db, { sub: OTHER_T }, (x) => x(`select grade_quiz_attempt($1,$2::jsonb)`, [att.id, JSON.stringify({ [QE]: { points: 3 } })]))).rejects.toThrow(/forbidden/);
    await expect(as(db, { sub: TEACHER }, (x) => x(`select grade_quiz_attempt($1,$2::jsonb)`, [att.id, JSON.stringify({ [QE]: { points: 99 } })]))).rejects.toThrow(/invalid_grades/);
    const graded = await as(db, { sub: TEACHER }, (x) => x<{ r: { score_percent: number; passed: boolean } }>(`select grade_quiz_attempt($1,$2::jsonb) as r`, [att.id, JSON.stringify({ [QE]: { points: 3, feedback: 'Great' } })]), { commit: true });
    expect(graded[0].r).toEqual({ score_percent: 100, passed: true });
    const [row] = await q<{ review_status: string; passed: boolean }>(`select review_status, passed from quiz_attempts where id=$1`, [att.id]).then((r) => r.rows);
    expect(row).toEqual({ review_status: 'graded', passed: true });
    const note = await q<{ n: number }>(`select count(*)::int n from notifications where user_id=$1 and type='quiz_graded'`, [S1]).then((r) => r.rows[0].n);
    expect(note).toBe(1);
  });
  it('quizzes without essay questions behave exactly as before', async () => {
    const out = await as(db, { sub: S1 }, (x) => x<{ r: { review_status: string; passed: boolean } }>(`select submit_quiz_attempt($1,$2::jsonb) as r`, [QUIZ1, JSON.stringify({ [QMC]: 'b' })]));
    expect(out[0].r.review_status).toBe('graded');
    expect(out[0].r.passed).toBe(true);
  });
});
