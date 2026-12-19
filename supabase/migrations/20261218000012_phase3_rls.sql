-- DuesLedger — Migration 12: RLS + grants for the Phase 3 tables
-- (DATA_MODEL §§10, 12, 14, 15).
--
-- The pattern from migrations 01–09 holds: reads are role-scoped,
-- financial writes happen only through the security-definer RPCs, and
-- the audit log is read-only for bookkeepers and written only by the
-- system. Documents are the one member-visible Phase 3 table, gated by
-- their visibility column.

-- ---------------------------------------------------------------------------
-- documents — bookkeepers see all; owners see only 'owners'-visible
-- documents of their own association. The board manages them; nothing
-- is ever deleted through the API (retention is a legal duty).
-- ---------------------------------------------------------------------------

alter table public.documents enable row level security;

create policy documents_select on public.documents
  for select to authenticated
  using (
    public.is_association_bookkeeper(association_id)
    or (visibility = 'owners' and public.is_association_member(association_id))
  );

create policy documents_insert on public.documents
  for insert to authenticated
  with check (public.is_association_board_member(association_id));

create policy documents_update on public.documents
  for update to authenticated
  using (public.is_association_board_member(association_id))
  with check (public.is_association_board_member(association_id));

revoke all on public.documents from anon, authenticated;
grant select, insert, update on public.documents to authenticated;
grant all on public.documents to service_role;

-- ---------------------------------------------------------------------------
-- reserve_studies / reserve_components — bookkeeper reads, board
-- writes (studies are entered from the licensed firm's report; the
-- app never computes a study itself).
-- ---------------------------------------------------------------------------

alter table public.reserve_studies enable row level security;
alter table public.reserve_components enable row level security;

create policy reserve_studies_select on public.reserve_studies
  for select to authenticated
  using (public.is_association_bookkeeper(association_id));

create policy reserve_studies_insert on public.reserve_studies
  for insert to authenticated
  with check (public.is_association_board_member(association_id));

create policy reserve_studies_update on public.reserve_studies
  for update to authenticated
  using (public.is_association_board_member(association_id))
  with check (public.is_association_board_member(association_id));

create policy reserve_components_select on public.reserve_components
  for select to authenticated
  using (public.is_association_bookkeeper(association_id));

create policy reserve_components_insert on public.reserve_components
  for insert to authenticated
  with check (public.is_association_board_member(association_id));

create policy reserve_components_update on public.reserve_components
  for update to authenticated
  using (public.is_association_board_member(association_id))
  with check (public.is_association_board_member(association_id));

revoke all on public.reserve_studies, public.reserve_components
  from anon, authenticated;
grant select, insert, update
  on public.reserve_studies, public.reserve_components to authenticated;
grant all on public.reserve_studies, public.reserve_components
  to service_role;

-- ---------------------------------------------------------------------------
-- fund_transfers / fund_balance_cache / balance_verification_runs /
-- bank tables / treasurer_packets / audit_log — bookkeeper reads;
-- writes only via the definer RPCs in migration 11 (no table grants).
-- ---------------------------------------------------------------------------

alter table public.fund_transfers enable row level security;
alter table public.fund_balance_cache enable row level security;
alter table public.balance_verification_runs enable row level security;
alter table public.bank_import_batches enable row level security;
alter table public.bank_statement_lines enable row level security;
alter table public.bank_reconciliation_runs enable row level security;
alter table public.treasurer_packets enable row level security;
alter table public.audit_log enable row level security;

create policy fund_transfers_select on public.fund_transfers
  for select to authenticated
  using (public.is_association_bookkeeper(association_id));

create policy fund_balance_cache_select on public.fund_balance_cache
  for select to authenticated
  using (public.is_association_bookkeeper(association_id));

create policy balance_verification_select on public.balance_verification_runs
  for select to authenticated
  using (public.is_association_bookkeeper(association_id));

create policy bank_batches_select on public.bank_import_batches
  for select to authenticated
  using (public.is_association_bookkeeper(association_id));

create policy bank_lines_select on public.bank_statement_lines
  for select to authenticated
  using (public.is_association_bookkeeper(association_id));

create policy bank_recon_select on public.bank_reconciliation_runs
  for select to authenticated
  using (public.is_association_bookkeeper(association_id));

create policy treasurer_packets_select on public.treasurer_packets
  for select to authenticated
  using (public.is_association_bookkeeper(association_id));

create policy audit_log_select on public.audit_log
  for select to authenticated
  using (public.is_association_bookkeeper(association_id));

revoke all on
  public.fund_transfers,
  public.fund_balance_cache,
  public.balance_verification_runs,
  public.bank_import_batches,
  public.bank_statement_lines,
  public.bank_reconciliation_runs,
  public.treasurer_packets,
  public.audit_log
  from anon, authenticated;
grant select on
  public.fund_transfers,
  public.fund_balance_cache,
  public.balance_verification_runs,
  public.bank_import_batches,
  public.bank_statement_lines,
  public.bank_reconciliation_runs,
  public.treasurer_packets,
  public.audit_log
  to authenticated;
grant all on
  public.fund_transfers,
  public.fund_balance_cache,
  public.balance_verification_runs,
  public.bank_import_batches,
  public.bank_statement_lines,
  public.bank_reconciliation_runs,
  public.treasurer_packets,
  public.audit_log
  to service_role;

-- The two reserve views (security_invoker, so the policies above do
-- the gating).
grant select on public.reserve_study_funding, public.association_reserve_status
  to authenticated;
