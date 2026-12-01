-- RLS + privilege test for saved_items.
--
-- Capture jobs are trusted server writes. An authenticated owner may read and
-- delete their own items, but cannot insert a job or move worker-owned state.
-- Run with: supabase test db
--
-- Assertion conventions (Supabase RLS testing guide):
--   * missing grant / with-check violation -> throws_ok with SQLSTATE 42501
--   * using-clause filters rows               -> is_empty (not throws_ok)
--   * prove an allowed write via RETURNING, never lives_ok.

begin;
select plan(10);

-- Two users. Inserting directly into auth.users simulates sign-up;
-- the trigger provisions the matching public.users profile rows.
insert into auth.users (id, email)
values
  ('11111111-1111-1111-1111-111111111111', 'owner@example.com'),
  ('22222222-2222-2222-2222-222222222222', 'other@example.com');

-- Seed one capture job through the trusted server role, not through a client.
set local role service_role;

insert into public.saved_items (
  id,
  user_id,
  source_url,
  source_platform,
  status,
  transcript_status
)
values (
  '33333333-3333-4333-8333-333333333333',
  '11111111-1111-1111-1111-111111111111',
  'https://youtube.com/watch?v=abc',
  'youtube',
  'queued',
  'pending'
);

reset role;

-- --- As the owner: read, but never write worker state ----------------------
set local role authenticated;
set local request.jwt.claim.sub = '11111111-1111-1111-1111-111111111111';

select is(
  (select count(*)::int from public.saved_items),
  1,
  'the owner sees exactly their one item'
);

select throws_ok(
  $$insert into public.saved_items (user_id, source_url, source_platform)
    values ('11111111-1111-1111-1111-111111111111',
            'https://youtube.com/watch?v=direct',
            'youtube')$$,
  '42501',
  null,
  'the owner cannot create a capture job directly'
);

select throws_ok(
  $$truncate public.saved_items$$,
  '42501',
  null,
  'the owner cannot truncate every capture job'
);

select throws_ok(
  $$update public.saved_items
       set status = 'done',
           capture_state = '{"completedSteps":[],"failureReason":null}'::jsonb
     where id = '33333333-3333-4333-8333-333333333333'$$,
  '42501',
  null,
  'the owner cannot set worker-owned state directly'
);

-- --- As the other user: cannot see or mutate the owner's item --------------
set local request.jwt.claim.sub = '22222222-2222-2222-2222-222222222222';

select is_empty(
  $$select * from public.saved_items$$,
  'another user reads no items'
);

select throws_ok(
  $$update public.saved_items set title = 'stolen'$$,
  '42501',
  null,
  'another user cannot update an item'
);

select is_empty(
  $$delete from public.saved_items
     where id = '33333333-3333-4333-8333-333333333333'
    returning id$$,
  'another user deletes no items'
);

-- --- The service role owns worker transitions ------------------------------
set local role service_role;

select results_eq(
  $$update public.saved_items
       set status = 'processing'
     where id = '33333333-3333-4333-8333-333333333333'
    returning status$$,
  array['processing'],
  'the service role can move worker-owned state'
);

reset role;

-- --- The owner keeps the supported delete path -----------------------------
set local role authenticated;
set local request.jwt.claim.sub = '11111111-1111-1111-1111-111111111111';

select results_eq(
  $$delete from public.saved_items
     where id = '33333333-3333-4333-8333-333333333333'
    returning id$$,
  array['33333333-3333-4333-8333-333333333333']::uuid[],
  'the owner can delete their own item'
);

select is(
  (select count(*)::int from public.saved_items),
  0,
  'the owner sees zero items after deleting'
);

select * from finish();
rollback;
