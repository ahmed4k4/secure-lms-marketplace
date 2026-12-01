-- 0025: only students who can access a course may learn which quiz gates its lessons.
create or replace function public.course_locked_lessons(p_course_id uuid)
returns table (lesson_id uuid, quiz_id uuid, quiz_title text)
language sql stable security definer set search_path = public as $$
  select distinct on (l.id) l.id, q.id, q.title
  from public.courses c
  join public.lessons l on l.course_id = c.id
  join public.sections ls on ls.id = l.section_id
  join public.lessons p on p.course_id = c.id and p.id <> l.id
  join public.sections ps on ps.id = p.section_id
  join public.quizzes q on q.lesson_id = p.id and q.is_published and q.gates_next
  where c.id = p_course_id and c.sequential_unlock
    and public.has_course_access(c.id) and not public.can_manage_course(c.id)
    and (ps.position, p.position, p.created_at, p.id) < (ls.position, l.position, l.created_at, l.id)
    and not exists (select 1 from public.quiz_attempts a where a.quiz_id = q.id and a.user_id = auth.uid() and a.passed)
  order by l.id, ps.position, p.position, p.created_at
$$;
