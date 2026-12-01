-- RLS/contract test: private capture media bucket, manifest guard, sign-only
-- Storage policy, service-only checkpoints, and non-cascading deletion.
-- Run with: supabase test db
--
-- Storage API v1.79.28 ships storage.allow_only_operation(), so the signing
-- predicate is exercised directly by setting storage.operation.

begin;
select plan(47);

insert into auth.users (id, email)
values
  ('11111111-1111-1111-1111-111111111111', 'owner@example.com'),
  ('22222222-2222-2222-2222-222222222222', 'other@example.com');

-- Both items are claimed and processing so the RPC guards can be exercised.
insert into public.saved_items
  (id, user_id, source_url, source_platform, status, transcript_status, updated_at)
values
  ('aaaaaaaa-aaaa-aaaa-aaaa-aaaaaaaaaaaa',
   '11111111-1111-1111-1111-111111111111',
   'https://instagram.com/reel/owner', 'instagram', 'processing', 'pending',
   '2026-11-30T00:00:00Z'),
  ('bbbbbbbb-bbbb-bbbb-bbbb-bbbbbbbbbbbb',
   '22222222-2222-2222-2222-222222222222',
   'https://instagram.com/reel/other', 'instagram', 'processing', 'pending',
   '2026-11-30T00:00:00Z');

-- Objects are seeded directly (the owner never uploads) so the SELECT policy
-- can be tested against a committed manifest below.
insert into storage.objects (bucket_id, name, owner_id)
values
  ('capture-media',
   '11111111-1111-1111-1111-111111111111/aaaaaaaa-aaaa-aaaa-aaaa-aaaaaaaaaaaa/thumbnail.jpg',
   '11111111-1111-1111-1111-111111111111'),
  ('capture-media',
   '11111111-1111-1111-1111-111111111111/aaaaaaaa-aaaa-aaaa-aaaa-aaaaaaaaaaaa/frame-00.jpg',
   '11111111-1111-1111-1111-111111111111'),
  ('capture-media',
   '11111111-1111-1111-1111-111111111111/aaaaaaaa-aaaa-aaaa-aaaa-aaaaaaaaaaaa/evil.jpg',
   '11111111-1111-1111-1111-111111111111'),
  ('capture-media',
   '22222222-2222-2222-2222-222222222222/bbbbbbbb-bbbb-bbbb-bbbb-bbbbbbbbbbbb/thumbnail.jpg',
   '22222222-2222-2222-2222-222222222222');

-- ---------------------------------------------------------------------------
-- Bucket configuration
-- ---------------------------------------------------------------------------
select is(
  (select public from storage.buckets where id = 'capture-media'),
  false,
  'the capture-media bucket is private'
);

select is(
  (select file_size_limit from storage.buckets where id = 'capture-media'),
  1048576::bigint,
  'the capture-media bucket caps objects at 1 MiB'
);

select is(
  (select allowed_mime_types from storage.buckets where id = 'capture-media'),
  array['image/jpeg']::text[],
  'the capture-media bucket accepts only image/jpeg'
);

-- ---------------------------------------------------------------------------
-- Manifest is service-only
-- ---------------------------------------------------------------------------
select ok(
  (select relrowsecurity from pg_class
   where oid = 'public.capture_media_manifest'::regclass),
  'RLS is enabled on capture_media_manifest'
);

select is(
  (select count(*)::int from pg_policies
   where schemaname = 'public' and tablename = 'capture_media_manifest'),
  0,
  'capture_media_manifest has no user policies'
);

select is(
  (select count(*)::int
   from information_schema.role_table_grants
   where table_schema = 'public'
     and table_name = 'capture_media_manifest'
     and grantee = 'authenticated'),
  0,
  'authenticated has no table privileges on capture_media_manifest'
);

select is(
  (select count(*)::int
   from information_schema.role_table_grants
   where table_schema = 'public'
     and table_name = 'capture_media_manifest'
     and grantee = 'anon'),
  0,
  'anon has no table privileges on capture_media_manifest'
);

set local role authenticated;
set local request.jwt.claim.sub = '11111111-1111-1111-1111-111111111111';

select throws_ok(
  $$select * from public.capture_media_manifest$$,
  '42501',
  null::text,
  'authenticated cannot read the manifest table directly'
);

set local role anon;

select throws_ok(
  $$insert into public.capture_media_manifest (item_id, user_id, managed_keys)
    values ('aaaaaaaa-aaaa-aaaa-aaaa-aaaaaaaaaaaa',
            '11111111-1111-1111-1111-111111111111', array['x'])$$,
  '42501',
  null::text,
  'anon cannot write the manifest table directly'
);

reset role;

-- ---------------------------------------------------------------------------
-- RPC EXECUTE is service-role only
-- ---------------------------------------------------------------------------
select is(
  (select count(*)::int
   from unnest(array[
     'public.reserve_capture_media(uuid,uuid,timestamptz,text[])',
     'public.checkpoint_capture_media(uuid,uuid,timestamptz,jsonb,text,text,jsonb)',
     'public.finish_capture_item_delete(uuid,uuid)'
   ]) as f(sig)
   where has_function_privilege('service_role', f.sig::regprocedure, 'EXECUTE')),
  3,
  'service_role can execute all three capture-media RPCs'
);

select is(
  (select count(*)::int
   from unnest(array[
     'public.reserve_capture_media(uuid,uuid,timestamptz,text[])',
     'public.checkpoint_capture_media(uuid,uuid,timestamptz,jsonb,text,text,jsonb)',
     'public.finish_capture_item_delete(uuid,uuid)'
   ]) as f(sig)
   where has_function_privilege('authenticated', f.sig::regprocedure, 'EXECUTE')),
  0,
  'authenticated cannot execute any capture-media RPC'
);

select is(
  (select count(*)::int
   from unnest(array[
     'public.reserve_capture_media(uuid,uuid,timestamptz,text[])',
     'public.checkpoint_capture_media(uuid,uuid,timestamptz,jsonb,text,text,jsonb)',
     'public.finish_capture_item_delete(uuid,uuid)'
   ]) as f(sig)
   where has_function_privilege('anon', f.sig::regprocedure, 'EXECUTE')),
  0,
  'anon cannot execute any capture-media RPC'
);

-- ---------------------------------------------------------------------------
-- Reservation + checkpoint flow (service role)
-- ---------------------------------------------------------------------------
set local role service_role;

select is(
  (select state from public.reserve_capture_media(
    'aaaaaaaa-aaaa-aaaa-aaaa-aaaaaaaaaaaa',
    '11111111-1111-1111-1111-111111111111',
    '2000-01-01T00:00:00Z',
    array[
      '11111111-1111-1111-1111-111111111111/aaaaaaaa-aaaa-aaaa-aaaa-aaaaaaaaaaaa/thumbnail.jpg',
      '11111111-1111-1111-1111-111111111111/aaaaaaaa-aaaa-aaaa-aaaa-aaaaaaaaaaaa/frame-00.jpg'
    ]
  )),
  null::text,
  'reservation with a stale updated_at loses the claim'
);

select is(
  (select state from public.reserve_capture_media(
    'aaaaaaaa-aaaa-aaaa-aaaa-aaaaaaaaaaaa',
    '11111111-1111-1111-1111-111111111111',
    (select updated_at from public.saved_items
      where id = 'aaaaaaaa-aaaa-aaaa-aaaa-aaaaaaaaaaaa'),
    array[
      '11111111-1111-1111-1111-111111111111/aaaaaaaa-aaaa-aaaa-aaaa-aaaaaaaaaaaa/thumbnail.jpg',
      '11111111-1111-1111-1111-111111111111/aaaaaaaa-aaaa-aaaa-aaaa-aaaaaaaaaaaa/frame-00.jpg'
    ]
  )),
  'reserved',
  'a valid claim reserves the media guard before upload'
);

select is(
  (select state from public.reserve_capture_media(
    'aaaaaaaa-aaaa-aaaa-aaaa-aaaaaaaaaaaa',
    '11111111-1111-1111-1111-111111111111',
    (select updated_at from public.saved_items
      where id = 'aaaaaaaa-aaaa-aaaa-aaaa-aaaaaaaaaaaa'),
    array[
      '11111111-1111-1111-1111-111111111111/aaaaaaaa-aaaa-aaaa-aaaa-aaaaaaaaaaaa/thumbnail.jpg',
      '11111111-1111-1111-1111-111111111111/aaaaaaaa-aaaa-aaaa-aaaa-aaaaaaaaaaaa/frame-00.jpg'
    ]
  )),
  'reserved',
  'a repeated reservation keeps the reserved guard'
);

select is(
  (select id from public.checkpoint_capture_media(
    'aaaaaaaa-aaaa-aaaa-aaaa-aaaaaaaaaaaa',
    '11111111-1111-1111-1111-111111111111',
    (select updated_at from public.saved_items
      where id = 'aaaaaaaa-aaaa-aaaa-aaaa-aaaaaaaaaaaa'),
    '{"completedSteps":["caption","transcript"],"failureReason":null,"embedRequestsUsed":2}'::jsonb,
    'processed',
    'transcript',
    '[{"startSeconds":0,"endSeconds":2.5,"text":"hello","language":"en"}]'::jsonb
  )),
  'aaaaaaaa-aaaa-aaaa-aaaa-aaaaaaaaaaaa'::uuid,
  'the transcript checkpoint updates the claimed item'
);

select is(
  (select count(*)::int from public.transcript_segments
   where item_id = 'aaaaaaaa-aaaa-aaaa-aaaa-aaaaaaaaaaaa'),
  1,
  'the transcript checkpoint inserts the supplied rows'
);

select is(
  (select id from public.checkpoint_capture_media(
    'aaaaaaaa-aaaa-aaaa-aaaa-aaaaaaaaaaaa',
    '11111111-1111-1111-1111-111111111111',
    (select updated_at from public.saved_items
      where id = 'aaaaaaaa-aaaa-aaaa-aaaa-aaaaaaaaaaaa'),
    '{"completedSteps":["caption","transcript"],"failureReason":null}'::jsonb,
    'processed',
    'transcript',
    '[{"startSeconds":0,"endSeconds":2.5,"text":"hello","language":"en"}]'::jsonb
  )),
  'aaaaaaaa-aaaa-aaaa-aaaa-aaaaaaaaaaaa'::uuid,
  'a second transcript checkpoint succeeds'
);

select is(
  (select capture_state ->> 'embedRequestsUsed'
   from public.saved_items
   where id = 'aaaaaaaa-aaaa-aaaa-aaaa-aaaaaaaaaaaa'),
  '2',
  'the checkpoint preserves embedRequestsUsed when the payload omits it'
);

select is(
  (select id from public.checkpoint_capture_media(
    'aaaaaaaa-aaaa-aaaa-aaaa-aaaaaaaaaaaa',
    '11111111-1111-1111-1111-111111111111',
    (select updated_at from public.saved_items
      where id = 'aaaaaaaa-aaaa-aaaa-aaaa-aaaaaaaaaaaa'),
    '{"completedSteps":["caption","transcript"],"failureReason":null}'::jsonb,
    'processed',
    'transcript',
    '[]'::jsonb
  )),
  'aaaaaaaa-aaaa-aaaa-aaaa-aaaaaaaaaaaa'::uuid,
  'an empty transcript checkpoint succeeds'
);

select is(
  (select count(*)::int from public.transcript_segments
   where item_id = 'aaaaaaaa-aaaa-aaaa-aaaa-aaaaaaaaaaaa'),
  0,
  'an empty transcript checkpoint clears the prior rows'
);

select is(
  (select id from public.checkpoint_capture_media(
    'aaaaaaaa-aaaa-aaaa-aaaa-aaaaaaaaaaaa',
    '11111111-1111-1111-1111-111111111111',
    (select updated_at from public.saved_items
      where id = 'aaaaaaaa-aaaa-aaaa-aaaa-aaaaaaaaaaaa'),
    '{"completedSteps":["caption","transcript"],"failureReason":null}'::jsonb,
    'processed',
    'transcript',
    '[{"startSeconds":0,"endSeconds":2.5,"text":"again","language":"en"}]'::jsonb
  )),
  'aaaaaaaa-aaaa-aaaa-aaaa-aaaaaaaaaaaa'::uuid,
  'transcript rows can be restored after an empty checkpoint'
);

select is(
  (select count(*)::int from public.transcript_segments
   where item_id = 'aaaaaaaa-aaaa-aaaa-aaaa-aaaaaaaaaaaa'),
  1,
  'the restored transcript row is durable'
);

select is(
  (select id from public.checkpoint_capture_media(
    'aaaaaaaa-aaaa-aaaa-aaaa-aaaaaaaaaaaa',
    '11111111-1111-1111-1111-111111111111',
    (select updated_at from public.saved_items
      where id = 'aaaaaaaa-aaaa-aaaa-aaaa-aaaaaaaaaaaa'),
    '{"completedSteps":["caption","transcript","ocr"],"failureReason":null}'::jsonb,
    'processed',
    'ocr',
    '[
      {"assetType":"frame","storagePath":"11111111-1111-1111-1111-111111111111/aaaaaaaa-aaaa-aaaa-aaaa-aaaaaaaaaaaa/frame-00.jpg","timestampSeconds":1.5,"ocrText":"先煲水"},
      {"assetType":"thumbnail","storagePath":"11111111-1111-1111-1111-111111111111/aaaaaaaa-aaaa-aaaa-aaaa-aaaaaaaaaaaa/thumbnail.jpg","timestampSeconds":null,"ocrText":null}
    ]'::jsonb
  )),
  'aaaaaaaa-aaaa-aaaa-aaaa-aaaaaaaaaaaa'::uuid,
  'the OCR checkpoint commits the capture'
);

select is(
  (select count(*)::int from public.media_assets
   where item_id = 'aaaaaaaa-aaaa-aaaa-aaaa-aaaaaaaaaaaa'),
  2,
  'the OCR checkpoint writes exactly the managed frame and thumbnail rows'
);

select is(
  (select state from public.capture_media_manifest
   where item_id = 'aaaaaaaa-aaaa-aaaa-aaaa-aaaaaaaaaaaa'),
  'committed',
  'the OCR checkpoint marks the manifest committed'
);

select throws_ok(
  $$select public.checkpoint_capture_media(
    'aaaaaaaa-aaaa-aaaa-aaaa-aaaaaaaaaaaa',
    '11111111-1111-1111-1111-111111111111',
    (select updated_at from public.saved_items
      where id = 'aaaaaaaa-aaaa-aaaa-aaaa-aaaaaaaaaaaa'),
    '{"completedSteps":["caption","transcript","ocr"],"failureReason":null}'::jsonb,
    'processed',
    'ocr',
    '[{"assetType":"frame","storagePath":"11111111-1111-1111-1111-111111111111/aaaaaaaa-aaaa-aaaa-aaaa-aaaaaaaaaaaa/frame-05.jpg","timestampSeconds":1.5,"ocrText":""}]'::jsonb
  )$$,
  '22023',
  null::text,
  'an out-of-set media key is rejected'
);

select is(
  (select count(*)::int from public.media_assets
   where item_id = 'aaaaaaaa-aaaa-aaaa-aaaa-aaaaaaaaaaaa'),
  2,
  'a rejected OCR checkpoint rolls back and keeps the committed rows'
);

select is(
  (select id from public.checkpoint_capture_media(
    'aaaaaaaa-aaaa-aaaa-aaaa-aaaaaaaaaaaa',
    '11111111-1111-1111-1111-111111111111',
    '2000-01-01T00:00:00Z',
    '{"completedSteps":["caption"],"failureReason":null}'::jsonb,
    'processed',
    'transcript',
    '[]'::jsonb
  )),
  null::uuid,
  'a checkpoint with a stale updated_at returns no row'
);

select is(
  (select count(*)::int from public.transcript_segments
   where item_id = 'aaaaaaaa-aaaa-aaaa-aaaa-aaaaaaaaaaaa'),
  1,
  'a lost transcript checkpoint leaves the durable rows untouched'
);

reset role;

-- ---------------------------------------------------------------------------
-- Sign-only Storage RLS. A forged media_assets row must not grant anything.
-- ---------------------------------------------------------------------------
set local role authenticated;
set local request.jwt.claim.sub = '22222222-2222-2222-2222-222222222222';

insert into public.media_assets (item_id, asset_type, storage_path, timestamp_seconds, ocr_text)
values (
  'bbbbbbbb-bbbb-bbbb-bbbb-bbbbbbbbbbbb',
  'thumbnail',
  '11111111-1111-1111-1111-111111111111/aaaaaaaa-aaaa-aaaa-aaaa-aaaaaaaaaaaa/thumbnail.jpg',
  null,
  null
);

set local storage.operation = 'storage.object.sign';

select is(
  (select count(*)::int from storage.objects
   where name = '11111111-1111-1111-1111-111111111111/aaaaaaaa-aaaa-aaaa-aaaa-aaaaaaaaaaaa/thumbnail.jpg'),
  0,
  'a forged media_assets row for a foreign path cannot sign'
);

reset role;

set local role authenticated;
set local request.jwt.claim.sub = '11111111-1111-1111-1111-111111111111';
set local storage.operation = 'storage.object.sign';

select is(
  (select count(*)::int from storage.objects where bucket_id = 'capture-media'),
  2,
  'the owner can sign exactly the committed managed keys'
);

select is(
  (select count(*)::int from storage.objects
   where name = '11111111-1111-1111-1111-111111111111/aaaaaaaa-aaaa-aaaa-aaaa-aaaaaaaaaaaa/thumbnail.jpg'),
  1,
  'the owner can sign the managed thumbnail'
);

select is(
  (select count(*)::int from storage.objects
   where name = '11111111-1111-1111-1111-111111111111/aaaaaaaa-aaaa-aaaa-aaaa-aaaaaaaaaaaa/frame-00.jpg'),
  1,
  'the owner can sign a managed frame'
);

select is(
  (select count(*)::int from storage.objects
   where name = '11111111-1111-1111-1111-111111111111/aaaaaaaa-aaaa-aaaa-aaaa-aaaaaaaaaaaa/evil.jpg'),
  0,
  'an unmanaged key under the owner prefix cannot sign'
);

select is(
  (select count(*)::int from storage.objects
   where name = '22222222-2222-2222-2222-222222222222/bbbbbbbb-bbbb-bbbb-bbbb-bbbbbbbbbbbb/thumbnail.jpg'),
  0,
  'the owner cannot sign another user''s object'
);

reset role;

update public.capture_media_manifest
   set state = 'reserved'
 where item_id = 'aaaaaaaa-aaaa-aaaa-aaaa-aaaaaaaaaaaa';

set local role authenticated;
set local request.jwt.claim.sub = '11111111-1111-1111-1111-111111111111';
set local storage.operation = 'storage.object.sign';

select is(
  (select count(*)::int from storage.objects where bucket_id = 'capture-media'),
  0,
  'a reserved manifest cannot sign any capture media'
);

reset role;

update public.capture_media_manifest
   set state = 'deleting'
 where item_id = 'aaaaaaaa-aaaa-aaaa-aaaa-aaaaaaaaaaaa';

set local role authenticated;
set local request.jwt.claim.sub = '11111111-1111-1111-1111-111111111111';
set local storage.operation = 'storage.object.sign';

select is(
  (select count(*)::int from storage.objects where bucket_id = 'capture-media'),
  0,
  'a deleting manifest cannot sign any capture media'
);

reset role;

update public.capture_media_manifest
   set state = 'committed'
 where item_id = 'aaaaaaaa-aaaa-aaaa-aaaa-aaaaaaaaaaaa';

set local role authenticated;
set local request.jwt.claim.sub = '11111111-1111-1111-1111-111111111111';
set local storage.operation = 'storage.object.get';

select is(
  (select count(*)::int from storage.objects where bucket_id = 'capture-media'),
  0,
  'a direct-download operation cannot read any capture media'
);

set local storage.operation = '';

select is(
  (select count(*)::int from storage.objects where bucket_id = 'capture-media'),
  0,
  'without the sign operation the policy denies all rows'
);

select throws_ok(
  $$select public.reserve_capture_media(
    'aaaaaaaa-aaaa-aaaa-aaaa-aaaaaaaaaaaa',
    '11111111-1111-1111-1111-111111111111',
    now(),
    array['11111111-1111-1111-1111-111111111111/aaaaaaaa-aaaa-aaaa-aaaa-aaaaaaaaaaaa/thumbnail.jpg']
  )$$,
  '42501',
  null::text,
  'an authenticated user cannot call the reservation RPC'
);

reset role;
set local role anon;

select throws_ok(
  $$select * from public.capture_media_manifest$$,
  '42501',
  null::text,
  'anon cannot read the manifest table'
);

reset role;

-- ---------------------------------------------------------------------------
-- FK RESTRICT: no saved_item (or account cascade) can bypass the guard.
-- ---------------------------------------------------------------------------
select throws_ok(
  $$delete from public.saved_items
    where id = 'aaaaaaaa-aaaa-aaaa-aaaa-aaaaaaaaaaaa'$$,
  '23503',
  null::text,
  'the guard blocks direct saved_item deletion'
);

select throws_ok(
  $$delete from auth.users
    where id = '11111111-1111-1111-1111-111111111111'$$,
  '23503',
  null::text,
  'the guard also blocks the account cascade path'
);

set local role service_role;

select is(
  public.finish_capture_item_delete(
    'aaaaaaaa-aaaa-aaaa-aaaa-aaaaaaaaaaaa',
    '11111111-1111-1111-1111-111111111111'
  ),
  true,
  'the finish RPC deletes the guard and parent atomically'
);

select is(
  (select count(*)::int from public.capture_media_manifest
   where item_id = 'aaaaaaaa-aaaa-aaaa-aaaa-aaaaaaaaaaaa'),
  0,
  'the finish RPC removes the manifest guard'
);

select is(
  (select count(*)::int from public.saved_items
   where id = 'aaaaaaaa-aaaa-aaaa-aaaa-aaaaaaaaaaaa'),
  0,
  'the finish RPC removes the owner-filtered saved_item'
);

select * from finish();
rollback;
