-- Capture-write boundary (SPEC §4.1, §5).
--
-- A SavedItem is a capture job. Only the validated server intake may create
-- one, and only the background worker may advance its worker-owned state
-- (`status`, `capture_state`, `caption`, `transcript_status`, ...). Owners keep
-- the read and delete paths the API exposes; they do not get a write path.
--
-- The backend now performs the intake with the server-only service client, so
-- the owner grant can be narrowed without breaking POST /api/capture. The
-- worker already uses the service client for every state transition.

drop policy if exists "saved_items owner access" on public.saved_items;

create policy "saved_items owner read"
  on public.saved_items for select
  using (auth.uid() = user_id);

create policy "saved_items owner delete"
  on public.saved_items for delete
  using (auth.uid() = user_id);

-- Explicit grants: reads and deletes only. Revoke every other table privilege
-- (including TRUNCATE, which bypasses RLS) so a future broad policy cannot turn
-- an accidentally re-granted write into a client path. The worker and the
-- trusted intake keep their server-side access.
revoke all on public.saved_items from public, anon, authenticated;
grant select, delete on public.saved_items to authenticated;
grant select, insert, update, delete on public.saved_items to service_role;
