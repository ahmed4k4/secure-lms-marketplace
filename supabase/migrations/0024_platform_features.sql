-- =====================================================================
-- 0024_platform_features.sql
-- Subscription (access) codes, video chapters/moments, quiz-gated sequential unlock,
-- essay questions with manual grading, and the DRM scheme recorded per video.
-- Everything is additive and OFF by default for existing courses.
-- =====================================================================

-- ---------- 1. DRM scheme per video (cenc = Chrome/Edge/Android, cbcs = FairPlay-capable) ----------
alter table public.lesson_videos
  add column if not exists drm_scheme text not null default 'cbcs' check (drm_scheme in ('cenc','cbcs'));

-- ---------- 2. Course switches ----------
alter table public.courses
  add column if not exists requires_access_code boolean not null default false,
  add column if not exists sequential_unlock    boolean not null default false;

-- Owners/admins change these switches through RLS-checked UPDATEs (column-level grants are used on courses).
grant update (requires_access_code, sequential_unlock) on public.courses to authenticated;

-- ---------- 3. Subscription / access codes ----------
create table public.access_codes (
  id              uuid primary key default gen_random_uuid(),
  code            text not null unique check (code ~ '^[A-Z0-9][A-Z0-9-]{3,39}$'),
  label           text check (char_length(label) <= 120),
  max_redemptions int  check (max_redemptions is null or max_redemptions between 1 and 100000),
  redeemed_count  int  not null default 0 check (redeemed_count >= 0),
  access_days     int  check (access_days is null or access_days between 1 and 3650),   -- null = lifetime
  expires_at      timestamptz,
  is_active       boolean not null default true,
  created_by      uuid references public.profiles(id) on delete set null,
  created_at      timestamptz not null default now(),
  check (max_redemptions is null or redeemed_count <= max_redemptions)
);
create table public.access_code_courses (
  code_id   uuid not null references public.access_codes(id) on delete cascade,
  course_id uuid not null references public.courses(id)     on delete cascade,
  primary key (code_id, course_id)
);
create table public.access_code_redemptions (
  id          uuid primary key default gen_random_uuid(),
  code_id     uuid not null references public.access_codes(id) on delete cascade,
  user_id     uuid not null references public.profiles(id)     on delete cascade,
  redeemed_at timestamptz not null default now(),
  unique (code_id, user_id)
);
create index access_code_redemptions_user_idx on public.access_code_redemptions (user_id);
create index access_code_courses_course_idx   on public.access_code_courses (course_id);

alter table public.access_codes            enable row level security;
alter table public.access_code_courses     enable row level security;
alter table public.access_code_redemptions enable row level security;
-- No policies and no grants for anon/authenticated: codes are never readable by clients.
-- Admins use the server-only service role; students redeem through the SECURITY DEFINER function below.
revoke all on public.access_codes, public.access_code_courses, public.access_code_redemptions from anon, authenticated;
grant all on public.access_codes, public.access_code_courses, public.access_code_redemptions to service_role;

create function public.redeem_access_code(p_code text) returns jsonb
language plpgsql security definer set search_path = public as $$
declare
  v_uid uuid := auth.uid();
  v_norm text := upper(regexp_replace(coalesce(p_code, ''), '\s', '', 'g'));
  v_code public.access_codes%rowtype;
  v_course record;
  v_exp timestamptz;
  v_courses jsonb := '[]'::jsonb;
begin
  if v_uid is null then raise exception 'not_authenticated' using errcode = '28000'; end if;
  if not public.is_account_active() then raise exception 'account_suspended' using errcode = '42501'; end if;
  if v_norm !~ '^[A-Z0-9][A-Z0-9-]{3,39}$' then raise exception 'code_invalid' using errcode = 'P0001'; end if;

  select * into v_code from public.access_codes where code = v_norm for update;   -- serialises concurrent redemptions
  if not found or not v_code.is_active then raise exception 'code_invalid' using errcode = 'P0001'; end if;
  if v_code.expires_at is not null and v_code.expires_at <= now() then raise exception 'code_expired' using errcode = 'P0001'; end if;
  if exists (select 1 from public.access_code_redemptions r where r.code_id = v_code.id and r.user_id = v_uid) then
    raise exception 'code_already_used' using errcode = 'P0001';
  end if;
  if v_code.max_redemptions is not null and v_code.redeemed_count >= v_code.max_redemptions then
    raise exception 'code_exhausted' using errcode = 'P0001';
  end if;

  v_exp := case when v_code.access_days is null then null else now() + make_interval(days => v_code.access_days) end;
  for v_course in
    select c.id, c.slug, c.title
    from public.access_code_courses cc join public.courses c on c.id = cc.course_id
    where cc.code_id = v_code.id and c.status = 'published'
  loop
    -- An administrator may have revoked this student from the course on purpose: a code does not override that.
    if exists (select 1 from public.entitlements e where e.user_id = v_uid and e.course_id = v_course.id
               and e.status = 'revoked' and e.revoked_reason in ('admin','policy','chargeback')) then
      continue;
    end if;
    insert into public.enrollments (user_id, course_id) values (v_uid, v_course.id) on conflict do nothing;
    insert into public.entitlements (user_id, course_id, source, status, expires_at, note)
    values (v_uid, v_course.id, 'coupon', 'active', v_exp, 'access code ' || v_code.code);
    v_courses := v_courses || jsonb_build_array(jsonb_build_object('id', v_course.id, 'slug', v_course.slug, 'title', v_course.title));
  end loop;
  if jsonb_array_length(v_courses) = 0 then raise exception 'code_no_courses' using errcode = 'P0001'; end if;

  insert into public.access_code_redemptions (code_id, user_id) values (v_code.id, v_uid);
  update public.access_codes set redeemed_count = redeemed_count + 1 where id = v_code.id;
  return jsonb_build_object('courses', v_courses);
end $$;
revoke execute on function public.redeem_access_code(text) from public, anon;
grant  execute on function public.redeem_access_code(text) to authenticated, service_role;

-- Courses that need a code cannot be joined through the open (free) enrolment path.
create or replace function public.enroll_free_course(p_course_id uuid) returns void
language plpgsql security definer set search_path = public as $$
declare v_uid uuid := auth.uid();
begin
  if v_uid is null then raise exception 'not_authenticated' using errcode = '28000'; end if;
  if not public.is_account_active() then raise exception 'account_suspended' using errcode = '42501'; end if;
  if not exists (select 1 from public.courses where id = p_course_id and status = 'published' and access_type = 'free' and not requires_access_code) then
    raise exception 'course_not_free_or_unavailable' using errcode = 'P0001';
  end if;
  if exists (select 1 from public.entitlements where user_id = v_uid and course_id = p_course_id
             and source = 'free' and status = 'revoked' and revoked_reason in ('admin','policy')) then
    raise exception 'access_revoked' using errcode = '42501';
  end if;
  insert into public.enrollments (user_id, course_id) values (v_uid, p_course_id) on conflict do nothing;
  insert into public.entitlements (user_id, course_id, source, status)
  select v_uid, p_course_id, 'free', 'active'
  where not exists (select 1 from public.entitlements e where e.user_id = v_uid and e.course_id = p_course_id
                    and e.source = 'free' and e.status = 'active');
end $$;

-- ---------- 4. Video chapters and moments ----------
create table public.lesson_markers (
  id            uuid primary key default gen_random_uuid(),
  lesson_id     uuid not null references public.lessons(id) on delete cascade,
  course_id     uuid not null references public.courses(id) on delete cascade,   -- synced from the lesson by trigger
  kind          text not null check (kind in ('chapter','moment')),
  title         text not null check (char_length(title) between 1 and 120),
  start_seconds int  not null check (start_seconds between 0 and 86400),
  created_at    timestamptz not null default now(),
  unique (lesson_id, kind, start_seconds)
);
create index lesson_markers_lesson_idx on public.lesson_markers (lesson_id, start_seconds);
create trigger markers_sync_course before insert on public.lesson_markers for each row execute function public.child_sync_course();
alter table public.lesson_markers enable row level security;
grant select on public.lesson_markers to authenticated;
grant insert (lesson_id, kind, title, start_seconds), update (kind, title, start_seconds), delete on public.lesson_markers to authenticated;
grant all on public.lesson_markers to service_role;
create policy markers_read on public.lesson_markers for select to authenticated
  using (public.can_access_lesson(lesson_id) or public.can_manage_course(course_id));
create policy markers_write on public.lesson_markers for all to authenticated
  using (public.can_manage_course(public.lesson_course(lesson_id)))
  with check (public.can_manage_course(public.lesson_course(lesson_id)));

-- ---------- 5. Quiz-gated sequential unlock ----------
alter table public.quizzes add column if not exists gates_next boolean not null default true;

-- A lesson is unlocked when every published, gating quiz attached to an EARLIER lesson (section order, then lesson order) was passed.
create function public.lesson_unlocked(p_lesson_id uuid) returns boolean
language sql stable security definer set search_path = public as $$
  select not exists (
    select 1
    from public.lessons l
    join public.sections ls on ls.id = l.section_id
    join public.lessons p on p.course_id = l.course_id and p.id <> l.id
    join public.sections ps on ps.id = p.section_id
    join public.quizzes q on q.lesson_id = p.id and q.is_published and q.gates_next
    where l.id = p_lesson_id
      and (ps.position, p.position, p.created_at, p.id) < (ls.position, l.position, l.created_at, l.id)
      and not exists (select 1 from public.quiz_attempts a
                      where a.quiz_id = q.id and a.user_id = auth.uid() and a.passed))
$$;

create or replace function public.can_access_lesson(p_lesson_id uuid) returns boolean
language sql stable security definer set search_path = public as $$
  select public.is_account_active() and exists (
    select 1 from public.lessons l join public.courses c on c.id = l.course_id
    where l.id = p_lesson_id
      and (public.can_manage_course(c.id)
           or (c.status in ('published','archived')
               and ((l.is_free_preview and c.status = 'published')
                    or (public.has_course_access(c.id) and (not c.sequential_unlock or public.lesson_unlocked(l.id)))))))
$$;

-- Which lessons are locked for the caller, and which quiz unlocks them (first blocker in course order).
create function public.course_locked_lessons(p_course_id uuid)
returns table (lesson_id uuid, quiz_id uuid, quiz_title text)
language sql stable security definer set search_path = public as $$
  select distinct on (l.id) l.id, q.id, q.title
  from public.courses c
  join public.lessons l on l.course_id = c.id
  join public.sections ls on ls.id = l.section_id
  join public.lessons p on p.course_id = c.id and p.id <> l.id
  join public.sections ps on ps.id = p.section_id
  join public.quizzes q on q.lesson_id = p.id and q.is_published and q.gates_next
  where c.id = p_course_id and c.sequential_unlock and not public.can_manage_course(c.id)
    and (ps.position, p.position, p.created_at, p.id) < (ls.position, l.position, l.created_at, l.id)
    and not exists (select 1 from public.quiz_attempts a where a.quiz_id = q.id and a.user_id = auth.uid() and a.passed)
  order by l.id, ps.position, p.position, p.created_at
$$;
grant execute on function public.lesson_unlocked(uuid), public.course_locked_lessons(uuid) to authenticated, service_role;

-- ---------- 6. Essay questions with manual grading ----------
alter table public.questions
  add column if not exists kind   text not null default 'mcq' check (kind in ('mcq','essay')),
  add column if not exists points int  not null default 1 check (points between 1 and 100);
alter table public.questions drop constraint if exists questions_options_check;
alter table public.questions add constraint questions_options_check check (
  jsonb_typeof(options) = 'array'
  and ((kind = 'mcq'   and jsonb_array_length(options) between 2 and 8)
    or (kind = 'essay' and jsonb_array_length(options) = 0)));

alter table public.quiz_attempts
  add column if not exists review_status text not null default 'graded' check (review_status in ('graded','pending')),
  add column if not exists essay_grades  jsonb,
  add column if not exists graded_by     uuid references public.profiles(id) on delete set null,
  add column if not exists graded_at     timestamptz;
create index if not exists quiz_attempts_pending_idx on public.quiz_attempts (course_id) where review_status = 'pending';

create or replace function public.submit_quiz_attempt(p_quiz_id uuid, p_answers jsonb) returns jsonb
language plpgsql security definer set search_path = public as $$
declare
  v_uid uuid := auth.uid(); v_quiz public.quizzes%rowtype;
  v_total_points int; v_earned int; v_essays int; v_score int; v_passed boolean; v_results jsonb; v_status text;
begin
  if v_uid is null or not public.is_account_active() then raise exception 'forbidden' using errcode = '42501'; end if;
  select * into v_quiz from public.quizzes where id = p_quiz_id and is_published;
  if not found then raise exception 'quiz_not_found' using errcode = 'P0002'; end if;
  if not public.has_course_access(v_quiz.course_id) then raise exception 'forbidden' using errcode = '42501'; end if;
  if p_answers is null or jsonb_typeof(p_answers) <> 'object' then raise exception 'invalid_answers' using errcode = '22023'; end if;
  -- Essay answers are free text: bound their size so an attempt row stays small.
  if exists (select 1 from public.questions q where q.quiz_id = p_quiz_id and q.kind = 'essay'
             and char_length(coalesce(p_answers ->> q.id::text, '')) > 8000) then
    raise exception 'invalid_answers' using errcode = '22023';
  end if;

  select coalesce(sum(q.points), 0),
         coalesce(sum(q.points) filter (where q.kind = 'mcq' and coalesce(p_answers ->> q.id::text = k.correct_option_id, false)), 0),
         count(*) filter (where q.kind = 'essay'),
         coalesce(jsonb_agg(jsonb_build_object('question_id', q.id,
                                               'correct', coalesce(p_answers ->> q.id::text = k.correct_option_id, false),
                                               'explanation', k.explanation) order by q.position) filter (where q.kind = 'mcq'), '[]'::jsonb)
    into v_total_points, v_earned, v_essays, v_results
  from public.questions q left join public.question_keys k on k.question_id = q.id
  where q.quiz_id = p_quiz_id and (q.kind = 'essay' or k.question_id is not null);
  if v_total_points = 0 then raise exception 'quiz_empty' using errcode = 'P0001'; end if;

  v_score  := round(100.0 * v_earned / v_total_points);
  v_status := case when v_essays > 0 then 'pending' else 'graded' end;
  -- With essay questions the result is provisional until an instructor grades them.
  v_passed := v_status = 'graded' and v_score >= v_quiz.pass_percent;
  insert into public.quiz_attempts (quiz_id, user_id, course_id, answers, score_percent, passed, review_status)
  values (p_quiz_id, v_uid, v_quiz.course_id, p_answers, v_score, v_passed, v_status);
  return jsonb_build_object('score_percent', v_score, 'passed', v_passed, 'results', v_results, 'review_status', v_status);
end $$;

-- p_grades: { "<essay question id>": { "points": 0..question.points, "feedback": "text" } }
create function public.grade_quiz_attempt(p_attempt_id uuid, p_grades jsonb) returns jsonb
language plpgsql security definer set search_path = public as $$
declare
  v_uid uuid := auth.uid(); v_att public.quiz_attempts%rowtype; v_quiz public.quizzes%rowtype;
  v_total int; v_mcq int; v_essay int := 0; v_score int; v_passed boolean; v_q record; v_clean jsonb := '{}'::jsonb; v_pts int;
begin
  if v_uid is null or not public.is_account_active() then raise exception 'forbidden' using errcode = '42501'; end if;
  select * into v_att from public.quiz_attempts where id = p_attempt_id for update;
  if not found then raise exception 'attempt_not_found' using errcode = 'P0002'; end if;
  if not public.can_manage_course(v_att.course_id) then raise exception 'forbidden' using errcode = '42501'; end if;
  if p_grades is null or jsonb_typeof(p_grades) <> 'object' then raise exception 'invalid_grades' using errcode = '22023'; end if;
  select * into v_quiz from public.quizzes where id = v_att.quiz_id;

  for v_q in select q.id, q.points from public.questions q where q.quiz_id = v_att.quiz_id and q.kind = 'essay' loop
    v_pts := coalesce((p_grades -> v_q.id::text ->> 'points')::int, 0);
    if v_pts < 0 or v_pts > v_q.points then raise exception 'invalid_grades' using errcode = '22023'; end if;
    v_essay := v_essay + v_pts;
    v_clean := v_clean || jsonb_build_object(v_q.id::text, jsonb_build_object('points', v_pts, 'feedback', left(coalesce(p_grades -> v_q.id::text ->> 'feedback', ''), 2000)));
  end loop;

  select coalesce(sum(q.points), 0),
         coalesce(sum(q.points) filter (where q.kind = 'mcq' and coalesce(v_att.answers ->> q.id::text = k.correct_option_id, false)), 0)
    into v_total, v_mcq
  from public.questions q left join public.question_keys k on k.question_id = q.id
  where q.quiz_id = v_att.quiz_id and (q.kind = 'essay' or k.question_id is not null);

  v_score  := case when v_total = 0 then 0 else round(100.0 * (v_mcq + v_essay) / v_total) end;
  v_passed := v_score >= v_quiz.pass_percent;
  update public.quiz_attempts
     set score_percent = v_score, passed = v_passed, review_status = 'graded', essay_grades = v_clean, graded_by = v_uid, graded_at = now()
   where id = p_attempt_id;
  insert into public.notifications (user_id, type, title, link)
  values (v_att.user_id, 'quiz_graded', v_quiz.title, '/dashboard/results');
  return jsonb_build_object('score_percent', v_score, 'passed', v_passed);
end $$;
revoke execute on function public.grade_quiz_attempt(uuid, jsonb) from public, anon;
grant  execute on function public.grade_quiz_attempt(uuid, jsonb) to authenticated, service_role;
