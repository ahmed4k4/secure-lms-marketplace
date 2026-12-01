-- Capacity defaults and bounded storage accounting.
-- The application intentionally caps a single upload at 5 GB; raise it only after sizing worker scratch storage.
update public.platform_settings set value = '5000'::jsonb, updated_at = now()
  where key = 'max_video_mb' and value = '1024'::jsonb;
update public.platform_settings set value = '50000'::jsonb, updated_at = now()
  where key = 'instructor_storage_quota_mb' and value = '5120'::jsonb;

create or replace function public.instructor_video_storage_usage(p_user_id uuid, p_exclude_lesson_id uuid default null)
returns bigint
language sql stable security definer set search_path = public as $$
  select coalesce(sum(lv.size_bytes), 0)::bigint
  from public.lesson_videos lv
  where lv.uploaded_by = p_user_id
    and (p_exclude_lesson_id is null or lv.lesson_id <> p_exclude_lesson_id)
    and lv.status <> 'failed';
$$;
revoke all on function public.instructor_video_storage_usage(uuid,uuid) from public, anon, authenticated;
grant execute on function public.instructor_video_storage_usage(uuid,uuid) to service_role;

create index if not exists lesson_videos_quota_lookup_idx
  on public.lesson_videos(uploaded_by, lesson_id) include (size_bytes, status);

comment on function public.instructor_video_storage_usage(uuid,uuid) is
  'Returns aggregate video storage for quota checks; callable only by the trusted application service role.';

-- Atomic per-instructor quota reservations prevent concurrent uploads from overbooking storage.
create table if not exists public.video_upload_reservations (
  id uuid primary key default gen_random_uuid(),
  user_id uuid not null references public.profiles(id) on delete cascade,
  lesson_id uuid not null references public.lessons(id) on delete cascade,
  expected_size bigint not null check (expected_size > 0),
  status text not null default 'reserved' check (status in ('reserved','committed','cancelled')),
  created_at timestamptz not null default now(),
  expires_at timestamptz not null default (now() + interval '2 hours')
);
create unique index if not exists video_upload_one_active_reservation_per_lesson
  on public.video_upload_reservations(lesson_id) where status = 'reserved';
create index if not exists video_upload_reservations_user_active_idx
  on public.video_upload_reservations(user_id, expires_at) where status = 'reserved';

alter table public.video_upload_reservations enable row level security;
revoke all on public.video_upload_reservations from anon, authenticated;
grant select, insert, update, delete on public.video_upload_reservations to service_role;

create or replace function public.reserve_instructor_video_upload(
  p_user_id uuid, p_lesson_id uuid, p_size_bytes bigint, p_quota_bytes bigint
) returns uuid
language plpgsql security definer set search_path = public as $$
declare
  v_used bigint;
  v_reservation uuid;
begin
  if p_user_id is null or p_lesson_id is null or p_size_bytes is null or p_size_bytes <= 0
     or p_quota_bytes is null or p_quota_bytes <= 0 or p_size_bytes > p_quota_bytes then
    raise exception 'invalid_upload_quota_request';
  end if;
  -- The caller has already passed can_manage_course in the server API; an active admin may upload
  -- on behalf of a course as well as an active instructor. Keep the quota attributable to uploader.
  if not exists (select 1 from public.profiles p where p.id = p_user_id and p.status = 'active') then
    raise exception 'active_account_required';
  end if;

  -- The same instructor can create only one quota reservation at a time per transaction.
  perform pg_advisory_xact_lock(hashtextextended(p_user_id::text, 0));
  update public.video_upload_reservations
     set status = 'cancelled'
   where user_id = p_user_id and status = 'reserved' and expires_at <= now();

  if exists (select 1 from public.video_upload_reservations r
              where r.lesson_id = p_lesson_id and r.status = 'reserved' and r.expires_at > now()) then
    raise exception 'upload_in_progress';
  end if;

  select coalesce(sum(v.size_bytes), 0)::bigint
    into v_used
    from public.lesson_videos v
   where v.uploaded_by = p_user_id and v.status not in ('failed','pending_upload') and v.lesson_id <> p_lesson_id;

  select v_used + coalesce(sum(r.expected_size), 0)::bigint
    into v_used
    from public.video_upload_reservations r
   where r.user_id = p_user_id and r.status = 'reserved'
     and r.expires_at > now() and r.lesson_id <> p_lesson_id;

  if v_used + p_size_bytes > p_quota_bytes then
    raise exception 'quota_exceeded';
  end if;

  insert into public.video_upload_reservations(user_id, lesson_id, expected_size)
  values (p_user_id, p_lesson_id, p_size_bytes)
  returning id into v_reservation;
  return v_reservation;
end;
$$;
revoke all on function public.reserve_instructor_video_upload(uuid,uuid,bigint,bigint) from public, anon, authenticated;
grant execute on function public.reserve_instructor_video_upload(uuid,uuid,bigint,bigint) to service_role;

create or replace function public.instructor_video_storage_usage(p_user_id uuid, p_exclude_lesson_id uuid default null)
returns bigint
language sql stable security definer set search_path = public as $$
  select (
    coalesce((select sum(lv.size_bytes)::bigint from public.lesson_videos lv
      where lv.uploaded_by = p_user_id and lv.status not in ('failed','pending_upload')
        and (p_exclude_lesson_id is null or lv.lesson_id <> p_exclude_lesson_id)), 0)
    +
    coalesce((select sum(r.expected_size)::bigint from public.video_upload_reservations r
      where r.user_id = p_user_id and r.status = 'reserved' and r.expires_at > now()
        and (p_exclude_lesson_id is null or r.lesson_id <> p_exclude_lesson_id)), 0)
  )::bigint;
$$;
revoke all on function public.instructor_video_storage_usage(uuid,uuid) from public, anon, authenticated;
grant execute on function public.instructor_video_storage_usage(uuid,uuid) to service_role;

comment on function public.reserve_instructor_video_upload(uuid,uuid,bigint,bigint) is
  'Atomically reserves video quota under a per-user advisory lock; service-role only.';
