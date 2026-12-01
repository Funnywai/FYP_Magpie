-- Durable logical-submission identity for POST /api/capture.
--
-- The client persists one submissionId per logical save and reuses it after an
-- ambiguous outcome or a close/reopen. The unique (user_id, submission_id)
-- index makes the server replay resolve to the same item for that owner while
-- a genuinely new save (new submissionId) still creates a new item.

alter table public.saved_items
  add column if not exists submission_id uuid;

-- Existing rows predate client submission ids. Give each its own id so the
-- column can become NOT NULL without merging distinct items.
update public.saved_items
   set submission_id = gen_random_uuid()
 where submission_id is null;

alter table public.saved_items
  alter column submission_id set default gen_random_uuid();

alter table public.saved_items
  alter column submission_id set not null;

alter table public.saved_items
  add constraint saved_items_user_submission_key unique (user_id, submission_id);

-- The trusted intake resolves the replay in one transaction. The caller's
-- proposed item id is used only by the winning insert; a replay returns the
-- existing owner-scoped item id and `created = false`.
create or replace function public.create_capture_item(
  p_id uuid,
  p_user_id uuid,
  p_source_url text,
  p_source_platform text,
  p_submission_id uuid
)
returns table (item_id uuid, created boolean)
language plpgsql
security definer
set search_path = ''
as $$
declare
  v_id uuid;
begin
  if p_id is null or p_user_id is null or p_submission_id is null then
    raise exception 'capture identity is required'
      using errcode = '22023';
  end if;

  if p_source_url is null or length(p_source_url) = 0 then
    raise exception 'source_url is required'
      using errcode = '22023';
  end if;

  if p_source_platform is null
     or p_source_platform not in ('instagram', 'youtube', 'threads', 'other') then
    raise exception 'invalid source_platform'
      using errcode = '22023';
  end if;

  insert into public.saved_items (
    id,
    user_id,
    source_url,
    source_platform,
    status,
    transcript_status,
    status_reason,
    capture_state,
    submission_id
  )
  values (
    p_id,
    p_user_id,
    p_source_url,
    p_source_platform,
    'queued',
    'pending',
    null,
    null,
    p_submission_id
  )
  on conflict (user_id, submission_id) do nothing
  returning id into v_id;

  if v_id is not null then
    return query select v_id, true;
    return;
  end if;

  select si.id
    into v_id
    from public.saved_items si
   where si.user_id = p_user_id
     and si.submission_id = p_submission_id;

  if v_id is null then
    raise exception 'capture submission could not be resolved'
      using errcode = '40001';
  end if;

  return query select v_id, false;
end;
$$;

revoke all on function public.create_capture_item(uuid, uuid, text, text, uuid)
  from public, anon, authenticated;
grant execute on function public.create_capture_item(uuid, uuid, text, text, uuid)
  to service_role;
