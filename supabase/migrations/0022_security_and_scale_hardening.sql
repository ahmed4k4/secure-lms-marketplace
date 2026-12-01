-- Security and scale hardening:
-- 1) Serialize concurrent playback claims per user to avoid stream-limit race conditions.
-- 2) Make course review transitions atomic and remove direct client write access to course status.

create or replace function public.reserve_playback_session(
  p_user_id uuid,
  p_lesson_id uuid,
  p_session_id text,
  p_ip_hash text,
  p_max_streams integer
) returns jsonb
language plpgsql security definer set search_path = public as $$
declare
  v_existing public.playback_sessions%rowtype;
  v_active integer;
begin
  if p_user_id is null or p_lesson_id is null
     or p_session_id !~ '^[0-9a-fA-F]{32}$'
     or p_ip_hash is null or p_ip_hash !~ '^[0-9a-f]{24}$'
     or p_max_streams is null or p_max_streams < 1 or p_max_streams > 10 then
    raise exception 'invalid_playback_claim' using errcode = '22023';
  end if;
  if not exists (select 1 from public.profiles p where p.id = p_user_id and p.status = 'active') then
    raise exception 'inactive_account' using errcode = '42501';
  end if;
  perform pg_advisory_xact_lock(hashtextextended(p_user_id::text, 0));

  select * into v_existing
  from public.playback_sessions
  where session_id = p_session_id and user_id = p_user_id
  for update;

  if v_existing.id is not null then
    update public.playback_sessions
      set lesson_id = p_lesson_id, ip_hash = p_ip_hash, last_seen_at = now()
      where id = v_existing.id;
    return jsonb_build_object('allowed', true, 'created', false);
  end if;

  if exists (select 1 from public.playback_sessions where session_id = p_session_id) then
    return jsonb_build_object('allowed', false, 'created', false);
  end if;

  select count(*)::integer into v_active
  from public.playback_sessions
  where user_id = p_user_id and last_seen_at >= now() - interval '90 seconds';

  if v_active >= p_max_streams then
    return jsonb_build_object('allowed', false, 'created', false);
  end if;

  insert into public.playback_sessions(user_id, lesson_id, session_id, ip_hash)
  values (p_user_id, p_lesson_id, lower(p_session_id), p_ip_hash);
  return jsonb_build_object('allowed', true, 'created', true);
end $$;
revoke all on function public.reserve_playback_session(uuid,uuid,text,text,integer) from public, anon, authenticated;
grant execute on function public.reserve_playback_session(uuid,uuid,text,text,integer) to service_role;

-- Instructors may edit course content but cannot write workflow state directly through PostgREST.
revoke update (status, rejection_reason, published_at) on public.courses from authenticated;

create or replace function public.submit_course_for_review(p_course_id uuid)
returns text
language plpgsql security definer set search_path = public as $$
declare
  v_course public.courses%rowtype;
  v_request public.category_requests%rowtype;
  v_next public.course_status;
begin
  if auth.uid() is null or not public.is_active_instructor() then
    raise exception 'permission_denied' using errcode = '42501';
  end if;
  select * into v_course from public.courses where id = p_course_id for update;
  if not found or v_course.created_by <> auth.uid() then
    raise exception 'course_not_found_or_not_owned' using errcode = '42501';
  end if;
  if v_course.status not in ('draft','rejected') then
    raise exception 'course_not_submittable' using errcode = '55000';
  end if;
  if not exists (select 1 from public.lessons l where l.course_id = p_course_id) then
    raise exception 'course_requires_lessons' using errcode = '23514';
  end if;
  if v_course.category_id is null and v_course.category_request_id is null then
    raise exception 'course_category_required' using errcode = '23514';
  end if;

  if v_course.category_request_id is not null then
    select * into v_request from public.category_requests where id = v_course.category_request_id for share;
    if not found then raise exception 'course_category_request_missing' using errcode = '23503'; end if;
    if v_request.requested_by <> auth.uid() then raise exception 'category_request_not_owned' using errcode = '42501'; end if;
    if v_request.status = 'pending' then
      v_next := 'category_pending';
    elsif v_request.status = 'approved' and v_request.category_id is not null then
      update public.courses set category_id = v_request.category_id, category_request_id = null where id = p_course_id;
      v_next := 'in_review';
    else
      raise exception 'course_category_request_rejected' using errcode = '23514';
    end if;
  else
    v_next := 'in_review';
  end if;

  update public.courses set status = v_next, rejection_reason = null where id = p_course_id;
  return v_next::text;
end $$;
revoke all on function public.submit_course_for_review(uuid) from public, anon;
grant execute on function public.submit_course_for_review(uuid) to authenticated;

create or replace function public.withdraw_course_review(p_course_id uuid)
returns boolean
language plpgsql security definer set search_path = public as $$
declare v_course public.courses%rowtype;
begin
  if auth.uid() is null or not public.is_active_instructor() then
    raise exception 'permission_denied' using errcode = '42501';
  end if;
  select * into v_course from public.courses where id = p_course_id for update;
  if not found or v_course.created_by <> auth.uid() then
    raise exception 'course_not_found_or_not_owned' using errcode = '42501';
  end if;
  if v_course.status <> 'in_review' then
    raise exception 'course_not_withdrawable' using errcode = '55000';
  end if;
  update public.courses set status = 'draft' where id = p_course_id;
  return true;
end $$;
revoke all on function public.withdraw_course_review(uuid) from public, anon;
grant execute on function public.withdraw_course_review(uuid) to authenticated;

create index if not exists playback_sessions_active_user_idx
  on public.playback_sessions(user_id, last_seen_at desc);
create index if not exists lesson_videos_uploaded_by_idx
  on public.lesson_videos(uploaded_by, created_at desc);
comment on function public.reserve_playback_session(uuid,uuid,text,text,integer) is
  'Atomically reserves an active playback slot per user; callable only by the trusted application service role.';
comment on function public.submit_course_for_review(uuid) is
  'Validates instructor ownership, course readiness and category approval before entering the review queue.';
