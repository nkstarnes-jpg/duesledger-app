-- DuesLedger — Migration 09: Row Level Security for Phase 2 tables.
--
-- Same rule zero as migration 05: one association never sees another's
-- data, and nothing is public. Writes to money tables happen ONLY
-- through the security-definer functions in migration 08 (board-checked)
-- or the service_role webhook path — there are deliberately no direct
-- INSERT/UPDATE policies on payments, allocations, or reconciliation
-- runs for the authenticated role.

-- ---------------------------------------------------------------------------
-- payments — board/bookkeeper see the association's payments; a unit's
-- current owner sees their own unit's payments. Nobody writes directly.
-- ---------------------------------------------------------------------------

alter table public.payments enable row level security;

create policy payments_select_bookkeeper_or_unit_owner on public.payments
  for select to authenticated
  using (
    public.is_association_bookkeeper(association_id)
    or public.is_unit_owner(unit_id)
  );

-- ---------------------------------------------------------------------------
-- payment_allocations — same visibility as payments.
-- ---------------------------------------------------------------------------

alter table public.payment_allocations enable row level security;

create policy payment_allocations_select_bookkeeper_or_unit_owner
  on public.payment_allocations
  for select to authenticated
  using (
    public.is_association_bookkeeper(association_id)
    or public.is_unit_owner(unit_id)
  );

-- ---------------------------------------------------------------------------
-- stripe_events — the webhook inbox. NO policies and NO grants for the
-- API roles: only service_role (which bypasses RLS) reads or writes it.
-- Raw payment-event payloads are not board data.
-- ---------------------------------------------------------------------------

alter table public.stripe_events enable row level security;

-- ---------------------------------------------------------------------------
-- autopay_enrollments — board/bookkeeper see all; an owner sees and
-- manages their own enrollment (enroll / pause / cancel are owner acts).
-- ---------------------------------------------------------------------------

alter table public.autopay_enrollments enable row level security;

create policy autopay_select_bookkeeper_or_self on public.autopay_enrollments
  for select to authenticated
  using (
    public.is_association_bookkeeper(association_id)
    or exists (
      select 1 from public.owners o
      where o.id = autopay_enrollments.owner_id
        and o.portal_user_id = auth.uid()
        and o.ownership_end is null
    )
  );

create policy autopay_insert_board_or_self on public.autopay_enrollments
  for insert to authenticated
  with check (
    public.is_association_board_member(association_id)
    or exists (
      select 1 from public.owners o
      where o.id = autopay_enrollments.owner_id
        and o.portal_user_id = auth.uid()
        and o.ownership_end is null
        and o.unit_id = autopay_enrollments.unit_id
        and o.association_id = autopay_enrollments.association_id
    )
  );

create policy autopay_update_board_or_self on public.autopay_enrollments
  for update to authenticated
  using (
    public.is_association_board_member(association_id)
    or exists (
      select 1 from public.owners o
      where o.id = autopay_enrollments.owner_id
        and o.portal_user_id = auth.uid()
        and o.ownership_end is null
    )
  )
  with check (
    public.is_association_board_member(association_id)
    or exists (
      select 1 from public.owners o
      where o.id = autopay_enrollments.owner_id
        and o.portal_user_id = auth.uid()
        and o.ownership_end is null
        and o.unit_id = autopay_enrollments.unit_id
        and o.association_id = autopay_enrollments.association_id
    )
  );

-- ---------------------------------------------------------------------------
-- reminder_drafts — board only, end to end. (Sending is a human act;
-- there is no send path in the product, only the 'sent' marker.)
-- ---------------------------------------------------------------------------

alter table public.reminder_drafts enable row level security;

create policy reminder_drafts_select_board on public.reminder_drafts
  for select to authenticated
  using (public.is_association_board_member(association_id));

create policy reminder_drafts_insert_board on public.reminder_drafts
  for insert to authenticated
  with check (public.is_association_board_member(association_id));

create policy reminder_drafts_update_board on public.reminder_drafts
  for update to authenticated
  using (public.is_association_board_member(association_id))
  with check (public.is_association_board_member(association_id));

-- ---------------------------------------------------------------------------
-- reconciliation_runs — board/bookkeeper read; rows are created only by
-- the run_reconciliation RPC.
-- ---------------------------------------------------------------------------

alter table public.reconciliation_runs enable row level security;

create policy reconciliation_runs_select_bookkeeper
  on public.reconciliation_runs
  for select to authenticated
  using (public.is_association_bookkeeper(association_id));

-- ---------------------------------------------------------------------------
-- Grants (RLS still gates every row).
-- ---------------------------------------------------------------------------

grant select on
  public.payments, public.payment_allocations,
  public.reconciliation_runs, public.unit_ageing
  to authenticated;
grant select, insert, update on public.autopay_enrollments to authenticated;
grant select, insert, update on public.reminder_drafts to authenticated;
-- stripe_events: intentionally no grants to anon/authenticated.
