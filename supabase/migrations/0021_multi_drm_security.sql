-- Multi-DRM CENC metadata. Stop the previous non-DRM transcoder before applying this migration.
-- Existing HLS renditions are invalidated and re-queued so no clear-HLS stream remains playable.
alter table public.lesson_videos
  add column if not exists dash_manifest_key text,
  add column if not exists drm_protected boolean not null default false,
  add column if not exists drm_provider text,
  add column if not exists drm_key_ids text[] not null default '{}',
  add column if not exists drm_encrypted_keys jsonb not null default '[]'::jsonb,
  add column if not exists drm_key_iv text;

alter table public.lesson_videos drop constraint if exists lesson_videos_drm_provider_check;
alter table public.lesson_videos add constraint lesson_videos_drm_provider_check
  check (drm_provider is null or drm_provider in ('axinom'));

alter table public.lesson_videos drop constraint if exists lesson_videos_drm_key_iv_check;
alter table public.lesson_videos add constraint lesson_videos_drm_key_iv_check
  check (drm_key_iv is null or drm_key_iv ~ '^[0-9A-Fa-f]{32}$');

alter table public.lesson_videos drop constraint if exists lesson_videos_drm_metadata_check;
alter table public.lesson_videos add constraint lesson_videos_drm_metadata_check check (
  drm_protected = false OR (
    drm_provider = 'axinom'
    AND processing_status = 'ready'
    AND stream_manifest_key IS NOT NULL
    AND dash_manifest_key IS NOT NULL
    AND cardinality(drm_key_ids) > 0
    AND drm_key_iv IS NOT NULL
    AND CASE WHEN jsonb_typeof(drm_encrypted_keys) = 'array'
      THEN jsonb_array_length(drm_encrypted_keys) = cardinality(drm_key_ids)
        AND jsonb_array_length(drm_encrypted_keys) > 0
      ELSE false END
  )
);

comment on column public.lesson_videos.drm_encrypted_keys is
  'Axinom Direct Key Model ciphertext only: encrypted_key is wrapped by the server-side Communication Key. Never store raw content keys here.';
comment on column public.lesson_videos.drm_key_iv is
  'Hexadecimal 16-byte CENC key IV, used in the FairPlay skd Key URI; this is not a content key.';

-- Old output was HLS-only and therefore is deliberately no longer usable for playback.
update public.video_transcode_jobs
  set status = 'failed', finished_at = now(), heartbeat_at = null,
      last_error = 'Superseded by the Multi-DRM pipeline; reprocessing is required.'
where status in ('queued','processing');

update public.lesson_videos
  set drm_protected = false, drm_provider = null, drm_key_ids = '{}',
      drm_encrypted_keys = '[]'::jsonb, drm_key_iv = null,
      stream_manifest_key = null, dash_manifest_key = null,
      processing_status = case when status = 'ready' and object_key is not null then 'queued' else processing_status end,
      processing_error = case when status = 'ready' and object_key is not null then null else processing_error end,
      last_processed_at = case when status = 'ready' and object_key is not null then null else last_processed_at end;

insert into public.video_transcode_jobs(lesson_id, source_key, output_prefix)
select lv.lesson_id, lv.object_key, 'hls/' || lv.lesson_id::text || '/' || gen_random_uuid()::text
from public.lesson_videos lv
where lv.status = 'ready'
  and lv.object_key is not null
  and lv.processing_status = 'queued'
  and not exists (
    select 1 from public.video_transcode_jobs j
    where j.lesson_id = lv.lesson_id and j.status in ('queued','processing')
  );

create index if not exists lesson_videos_drm_ready_idx
  on public.lesson_videos(processing_status, drm_protected, last_processed_at desc)
  where status = 'ready';
