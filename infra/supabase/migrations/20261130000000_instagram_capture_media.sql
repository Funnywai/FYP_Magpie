-- Private capture media storage for Instagram frames + thumbnails (SPEC §3.4).
--
-- Only allowed derivatives live here: downscaled JPEG frames and a re-hosted
-- thumbnail. Keys are relative and canonical:
--   <userId>/<itemId>/frame-00.jpg .. frame-04.jpg
--   <userId>/<itemId>/thumbnail.jpg
--
-- The manifest is the write-ahead guard. A reservation is committed before any
-- upload; the OCR checkpoint marks it committed only after the objects exist.
-- Deleting a saved_item with a guard is blocked by ON DELETE RESTRICT until the
-- service-only deletion RPC runs, after Storage removal has been confirmed.

-- ---------------------------------------------------------------------------
-- Bucket: private, JPEG-only, 1 MiB. A precondition failure must not silently
-- accept a wrong public/limit configuration, so an existing mismatched row is
-- corrected while an already-correct row is left untouched.
-- ---------------------------------------------------------------------------
insert into storage.buckets (id, name, public, file_size_limit, allowed_mime_types)
values ('capture-media', 'capture-media', false, 1048576, array['image/jpeg'])
on conflict (id) do update
  set public = excluded.public,
      file_size_limit = excluded.file_size_limit,
      allowed_mime_types = excluded.allowed_mime_types
  where storage.buckets.public is distinct from excluded.public
     or storage.buckets.file_size_limit is distinct from excluded.file_size_limit
     or storage.buckets.allowed_mime_types is distinct from excluded.allowed_mime_types;

-- ---------------------------------------------------------------------------
-- capture_media_manifest — one guard row per item that has capture media.
-- ---------------------------------------------------------------------------
create table public.capture_media_manifest (
  item_id uuid primary key
    references public.saved_items (id) on delete restrict,
  user_id uuid not null
    references public.users (id) on delete restrict,
  managed_keys text[] not null
    check (cardinality(managed_keys) > 0)
    check (array_position(managed_keys, null) is null),
  state text not null default 'reserved'
    check (state in ('reserved', 'committed', 'deleting')),
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now()
);

create index capture_media_manifest_user_id_idx
  on public.capture_media_manifest (user_id);

create trigger capture_media_manifest_set_updated_at
  before update on public.capture_media_manifest
  for each row execute function public.set_updated_at();

alter table public.capture_media_manifest enable row level security;

-- Service-only: no policies exist for anon/authenticated, and table privileges
-- are revoked so a mistaken future policy cannot expose it by itself.
revoke all on public.capture_media_manifest from public, anon, authenticated;
grant select, insert, update, delete on public.capture_media_manifest to service_role;

-- ---------------------------------------------------------------------------
-- Helpers. The storage policy runs as an authenticated user, and the manifest
-- has no user-readable RLS, so the signing predicate must run SECURITY DEFINER.
-- ---------------------------------------------------------------------------
create schema if not exists private;

-- Preserve the earlier hardening: anon has no access to the private helpers.
revoke all on schema private from public, anon;
grant usage on schema private to authenticated, service_role;

create or replace function private.capture_media_key_is_canonical(
  p_user_id uuid,
  p_item_id uuid,
  p_key text
)
returns boolean
language sql
immutable
set search_path = ''
as $$
  select p_key is not null
    and p_user_id is not null
    and p_item_id is not null
    and p_key ~ (
      '^' || p_user_id::text || '/' || p_item_id::text
      || '/(frame-0[0-4]|thumbnail)\.jpg$'
    );
$$;

create or replace function private.capture_media_keys_are_valid(
  p_user_id uuid,
  p_item_id uuid,
  p_keys text[]
)
returns boolean
language sql
immutable
set search_path = ''
as $$
  select p_keys is not null
    and cardinality(p_keys) between 1 and 6
    and array_position(p_keys, null) is null
    and (select count(*) = count(distinct key) from unnest(p_keys) as key)
    and not exists (
      select 1
      from unnest(p_keys) as key
      where not private.capture_media_key_is_canonical(p_user_id, p_item_id, key)
    );
$$;

-- Validate the caller-supplied capture_state and keep the durable embed budget
-- when the payload omits it. Raises 22023 (invalid_parameter_value) on a shape
-- the worker could not have produced.
create or replace function private.capture_media_normalize_state(
  p_state jsonb,
  p_existing jsonb
)
returns jsonb
language plpgsql
set search_path = ''
as $$
declare
  v_state jsonb := p_state;
  v_step text;
  v_seen text[] := array[]::text[];
  v_used numeric;
begin
  if v_state is null or jsonb_typeof(v_state) <> 'object' then
    raise exception 'capture_state must be a JSON object'
      using errcode = '22023';
  end if;

  if not (v_state ? 'completedSteps')
     or jsonb_typeof(v_state -> 'completedSteps') <> 'array' then
    raise exception 'capture_state.completedSteps must be an array'
      using errcode = '22023';
  end if;

  for v_step in
    select value from jsonb_array_elements_text(v_state -> 'completedSteps')
  loop
    if v_step not in ('caption', 'transcript', 'ocr') then
      raise exception 'capture_state.completedSteps contains an unknown step'
        using errcode = '22023';
    end if;
    if v_step = any(v_seen) then
      raise exception 'capture_state.completedSteps must not repeat a step'
        using errcode = '22023';
    end if;
    v_seen := array_append(v_seen, v_step);
  end loop;

  if not (v_state ? 'failureReason')
     or jsonb_typeof(v_state -> 'failureReason') not in ('null', 'string') then
    raise exception 'capture_state.failureReason must be a string or null'
      using errcode = '22023';
  end if;

  if v_state ? 'embedRequestsUsed' then
    if jsonb_typeof(v_state -> 'embedRequestsUsed') <> 'number' then
      raise exception 'capture_state.embedRequestsUsed must be a number'
        using errcode = '22023';
    end if;
    v_used := (v_state ->> 'embedRequestsUsed')::numeric;
    if v_used < 0 or v_used > 3 or v_used <> trunc(v_used) then
      raise exception 'capture_state.embedRequestsUsed must be an integer from 0 to 3'
        using errcode = '22023';
    end if;
  elsif p_existing is not null
        and jsonb_typeof(p_existing) = 'object'
        and p_existing ? 'embedRequestsUsed' then
    v_state := v_state
      || jsonb_build_object('embedRequestsUsed', p_existing -> 'embedRequestsUsed');
  end if;

  if v_state ? 'embedAttemptUnresolved'
     and jsonb_typeof(v_state -> 'embedAttemptUnresolved') <> 'boolean' then
    raise exception 'capture_state.embedAttemptUnresolved must be a boolean'
      using errcode = '22023';
  end if;

  if v_state ? 'embedPostPagePending'
     and jsonb_typeof(v_state -> 'embedPostPagePending') <> 'boolean' then
    raise exception 'capture_state.embedPostPagePending must be a boolean'
      using errcode = '22023';
  end if;

  return v_state;
end;
$$;

-- Signing authority comes only from the committed manifest and the exact key;
-- media_assets.storage_path and storage.objects.owner_id are never trusted.
create or replace function private.capture_media_can_sign(
  p_user_id uuid,
  p_item_id text,
  p_object_name text
)
returns boolean
language sql
stable
security definer
set search_path = ''
as $$
  select coalesce(exists (
    select 1
    from public.capture_media_manifest m
    join public.saved_items si on si.id = m.item_id
    where m.item_id::text = p_item_id
      and m.user_id = p_user_id
      and si.user_id = p_user_id
      and m.state = 'committed'
      and p_object_name = any (m.managed_keys)
  ), false);
$$;

revoke all on function private.capture_media_key_is_canonical(uuid, uuid, text)
  from public, anon, authenticated;
revoke all on function private.capture_media_keys_are_valid(uuid, uuid, text[])
  from public, anon, authenticated;
revoke all on function private.capture_media_normalize_state(jsonb, jsonb)
  from public, anon, authenticated;
revoke all on function private.capture_media_can_sign(uuid, text, text)
  from public, anon;

grant execute on function private.capture_media_key_is_canonical(uuid, uuid, text)
  to service_role;
grant execute on function private.capture_media_keys_are_valid(uuid, uuid, text[])
  to service_role;
grant execute on function private.capture_media_normalize_state(jsonb, jsonb)
  to service_role;
grant execute on function private.capture_media_can_sign(uuid, text, text)
  to authenticated, service_role;

-- ---------------------------------------------------------------------------
-- Storage RLS: authenticated users may only mint signed URLs (never list or
-- download directly), only for their own committed, non-deleting guard and an
-- exact managed key. Storage API v1.79.28 provides storage.allow_only_operation.
-- ---------------------------------------------------------------------------
drop policy if exists "capture media sign only" on storage.objects;

create policy "capture media sign only"
  on storage.objects for select
  to authenticated
  using (
    bucket_id = 'capture-media'
    and storage.allow_only_operation('storage.object.sign')
    and array_length(storage.foldername(name), 1) = 2
    and (storage.foldername(name))[1] = (select auth.uid())::text
    and storage.filename(name) ~ '^(frame-0[0-4]|thumbnail)\.jpg$'
    and private.capture_media_can_sign(
      (select auth.uid()),
      (storage.foldername(name))[2],
      name
    )
  );

-- ---------------------------------------------------------------------------
-- RPC 1: reserve the media guard before any upload.
-- Returns the manifest row, or no row when the claim was lost.
-- ---------------------------------------------------------------------------
create or replace function public.reserve_capture_media(
  p_item_id uuid,
  p_user_id uuid,
  p_expected_updated_at timestamptz,
  p_keys text[]
)
returns setof public.capture_media_manifest
language plpgsql
security definer
set search_path = ''
as $$
declare
  v_item public.saved_items;
  v_manifest public.capture_media_manifest;
begin
  select *
    into v_item
    from public.saved_items
   where id = p_item_id
     and user_id = p_user_id
   for update;

  if not found
     or v_item.status <> 'processing'
     or v_item.updated_at <> p_expected_updated_at then
    return;
  end if;

  if not private.capture_media_keys_are_valid(p_user_id, p_item_id, p_keys) then
    raise exception 'invalid capture media keys'
      using errcode = '22023';
  end if;

  select *
    into v_manifest
    from public.capture_media_manifest
   where item_id = p_item_id
   for update;

  if found then
    -- Never let a stale reservation resurrect media after deletion started.
    if v_manifest.user_id <> p_user_id or v_manifest.state = 'deleting' then
      return;
    end if;

    if v_manifest.state = 'committed' then
      return next v_manifest;
      return;
    end if;

    update public.capture_media_manifest
       set managed_keys = p_keys
     where item_id = p_item_id
       and user_id = p_user_id
    returning * into v_manifest;

    return next v_manifest;
    return;
  end if;

  insert into public.capture_media_manifest (item_id, user_id, managed_keys, state)
  values (p_item_id, p_user_id, p_keys, 'reserved')
  returning * into v_manifest;

  return next v_manifest;
end;
$$;

-- ---------------------------------------------------------------------------
-- RPC 2: durable checkpoint for transcript and OCR stages.
--   * transcript replaces the item's transcript rows (an empty array clears).
--   * ocr replaces only this capture's managed frame/thumbnail rows and marks
--     the manifest committed. Legacy/user-provided audio_assets are untouched.
-- Returns the updated saved_items row, or no row on a lost claim.
-- ---------------------------------------------------------------------------
create or replace function public.checkpoint_capture_media(
  p_item_id uuid,
  p_user_id uuid,
  p_expected_updated_at timestamptz,
  p_capture_state jsonb,
  p_transcript_status text,
  p_stage text,
  p_rows jsonb
)
returns setof public.saved_items
language plpgsql
security definer
set search_path = ''
as $$
declare
  v_item public.saved_items;
  v_state jsonb;
  v_manifest public.capture_media_manifest;
  v_row jsonb;
  v_start numeric;
  v_end numeric;
  v_type text;
  v_key text;
  v_keys text[] := array[]::text[];
  v_thumbnails integer := 0;
begin
  select *
    into v_item
    from public.saved_items
   where id = p_item_id
     and user_id = p_user_id
   for update;

  if not found
     or v_item.status <> 'processing'
     or v_item.updated_at <> p_expected_updated_at then
    return;
  end if;

  if p_transcript_status is null
     or p_transcript_status not in ('pending', 'processed', 'not_applicable', 'skipped') then
    raise exception 'invalid transcript_status'
      using errcode = '22023';
  end if;

  if p_stage is null or p_stage not in ('transcript', 'ocr') then
    raise exception 'invalid capture stage'
      using errcode = '22023';
  end if;

  if p_rows is null or jsonb_typeof(p_rows) <> 'array' then
    raise exception 'rows must be a JSON array'
      using errcode = '22023';
  end if;

  v_state := private.capture_media_normalize_state(p_capture_state, v_item.capture_state);

  if p_stage = 'transcript' then
    for v_row in
      select value from jsonb_array_elements(p_rows)
    loop
      if jsonb_typeof(v_row) <> 'object'
         or not (v_row ? 'startSeconds')
         or not (v_row ? 'endSeconds')
         or not (v_row ? 'text')
         or not (v_row ? 'language') then
        raise exception 'invalid transcript row shape'
          using errcode = '22023';
      end if;

      if jsonb_typeof(v_row -> 'startSeconds') <> 'number'
         or jsonb_typeof(v_row -> 'endSeconds') <> 'number' then
        raise exception 'transcript timestamps must be numbers'
          using errcode = '22023';
      end if;

      v_start := (v_row ->> 'startSeconds')::numeric;
      v_end := (v_row ->> 'endSeconds')::numeric;

      if v_start < 0 or v_end < v_start then
        raise exception 'invalid transcript timestamp range'
          using errcode = '22023';
      end if;

      if jsonb_typeof(v_row -> 'text') <> 'string'
         or (v_row ->> 'language') is null
         or (v_row ->> 'language') not in ('yue', 'zh', 'en') then
        raise exception 'invalid transcript text or language'
          using errcode = '22023';
      end if;
    end loop;

    delete from public.transcript_segments
     where item_id = p_item_id;

    insert into public.transcript_segments
      (item_id, start_seconds, end_seconds, text, language)
    select
      p_item_id,
      (value ->> 'startSeconds')::numeric,
      (value ->> 'endSeconds')::numeric,
      value ->> 'text',
      value ->> 'language'
    from jsonb_array_elements(p_rows);
  else
    select *
      into v_manifest
      from public.capture_media_manifest
     where item_id = p_item_id
       and user_id = p_user_id
     for update;

    if not found then
      raise exception 'capture media reservation is missing'
        using errcode = '22023';
    end if;

    if v_manifest.state = 'deleting' then
      raise exception 'capture media item is being deleted'
        using errcode = '22023';
    end if;

    for v_row in
      select value from jsonb_array_elements(p_rows)
    loop
      if jsonb_typeof(v_row) <> 'object'
         or not (v_row ? 'assetType')
         or not (v_row ? 'storagePath')
         or not (v_row ? 'timestampSeconds')
         or not (v_row ? 'ocrText') then
        raise exception 'invalid ocr row shape'
          using errcode = '22023';
      end if;

      v_type := v_row ->> 'assetType';
      v_key := v_row ->> 'storagePath';

      if v_type is null or v_type not in ('frame', 'thumbnail') then
        raise exception 'invalid media asset type'
          using errcode = '22023';
      end if;

      if not private.capture_media_key_is_canonical(p_user_id, p_item_id, v_key) then
        raise exception 'invalid capture media key'
          using errcode = '22023';
      end if;

      if v_key = any (v_keys) then
        raise exception 'duplicate capture media key'
          using errcode = '22023';
      end if;
      v_keys := array_append(v_keys, v_key);

      if v_type = 'frame' then
        if jsonb_typeof(v_row -> 'timestampSeconds') <> 'number'
           or jsonb_typeof(v_row -> 'ocrText') <> 'string' then
          raise exception 'frame rows need a numeric timestamp and string ocrText'
            using errcode = '22023';
        end if;

        v_start := (v_row ->> 'timestampSeconds')::numeric;
        if v_start < 0 then
          raise exception 'frame timestamp must not be negative'
            using errcode = '22023';
        end if;
      else
        v_thumbnails := v_thumbnails + 1;

        if jsonb_typeof(v_row -> 'timestampSeconds') <> 'null'
           or jsonb_typeof(v_row -> 'ocrText') <> 'null' then
          raise exception 'thumbnail rows need null timestamp and ocrText'
            using errcode = '22023';
        end if;
      end if;
    end loop;

    if v_thumbnails <> 1 then
      raise exception 'exactly one thumbnail row is required'
        using errcode = '22023';
    end if;

    if cardinality(v_keys) <> cardinality(v_manifest.managed_keys)
       or exists (
         select 1
         from unnest(v_keys) as key
         where key <> all (v_manifest.managed_keys)
       ) then
      raise exception 'ocr rows do not match the reserved media keys'
        using errcode = '22023';
    end if;

    -- Never publish visible media rows before every reserved object exists.
    if exists (
      select 1
      from unnest(v_manifest.managed_keys) as key
      where not exists (
        select 1
        from storage.objects o
        where o.bucket_id = 'capture-media'
          and o.name = key
      )
    ) then
      raise exception 'capture media objects are missing for the reserved keys'
        using errcode = '22023';
    end if;

    -- Only replace rows this capture reserved; never legacy audio/thumbnail rows.
    delete from public.media_assets
     where item_id = p_item_id
       and asset_type in ('frame', 'thumbnail')
       and storage_path = any (v_manifest.managed_keys);

    insert into public.media_assets
      (item_id, asset_type, storage_path, timestamp_seconds, ocr_text)
    select
      p_item_id,
      value ->> 'assetType',
      value ->> 'storagePath',
      case
        when value ->> 'assetType' = 'thumbnail' then null
        else (value ->> 'timestampSeconds')::numeric
      end,
      case
        when value ->> 'assetType' = 'thumbnail' then null
        else value ->> 'ocrText'
      end
    from jsonb_array_elements(p_rows);

    update public.capture_media_manifest
       set state = 'committed'
     where item_id = p_item_id
       and user_id = p_user_id
    returning * into v_manifest;
  end if;

  update public.saved_items
     set capture_state = v_state,
         transcript_status = p_transcript_status
   where id = p_item_id
     and user_id = p_user_id
  returning * into v_item;

  return next v_item;
end;
$$;

-- ---------------------------------------------------------------------------
-- RPC 3: atomic guard + owner-filtered parent deletion, after Storage removal.
-- ---------------------------------------------------------------------------
create or replace function public.finish_capture_item_delete(
  p_item_id uuid,
  p_user_id uuid
)
returns boolean
language plpgsql
security definer
set search_path = ''
as $$
begin
  perform 1
    from public.saved_items
   where id = p_item_id
     and user_id = p_user_id
   for update;

  if not found then
    return false;
  end if;

  delete from public.capture_media_manifest
   where item_id = p_item_id
     and user_id = p_user_id;

  delete from public.saved_items
   where id = p_item_id
     and user_id = p_user_id;

  return true;
end;
$$;

revoke all on function public.reserve_capture_media(uuid, uuid, timestamptz, text[])
  from public, anon, authenticated;
revoke all on function public.checkpoint_capture_media(uuid, uuid, timestamptz, jsonb, text, text, jsonb)
  from public, anon, authenticated;
revoke all on function public.finish_capture_item_delete(uuid, uuid)
  from public, anon, authenticated;

grant execute on function public.reserve_capture_media(uuid, uuid, timestamptz, text[])
  to service_role;
grant execute on function public.checkpoint_capture_media(uuid, uuid, timestamptz, jsonb, text, text, jsonb)
  to service_role;
grant execute on function public.finish_capture_item_delete(uuid, uuid)
  to service_role;
