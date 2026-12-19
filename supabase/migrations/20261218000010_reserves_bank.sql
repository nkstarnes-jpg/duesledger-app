-- DuesLedger — Migration 10: reserve tracker, documents (minimal),
-- fund transfers, balance cache + verification, bank reconciliation,
-- treasurer packets, audit log (Phase 3; DATA_MODEL §§8–10, 14, 15;
-- BUILD_ORDER Phase 3).
--
-- Design rules carried over from Phases 1–2:
-- * Balances are DERIVED from the immutable ledger. Phase 3 adds a
--   balance CACHE only as a verified mirror: the cache is never a
--   source of truth, and run_balance_verification (migration 11)
--   exists precisely to catch a cache that disagrees with the ledger.
-- * Reserve percent-funded is computed from the ledger's reserve
--   balances against the reserve study's required balances — never
--   typed in by hand.
-- * Bank statement lines are NOT ledger entries. They are the bank's
--   story, imported for matching; the ledger stays the books.
-- * Packets are frozen snapshots (same pattern as resale packets,
--   DATA_MODEL §12): generated from the live books, then immutable
--   history.

-- ---------------------------------------------------------------------------
-- Enums
-- ---------------------------------------------------------------------------

create type reserve_study_type as enum ('sirs', 'traditional', 'none_recorded');

create type document_category as enum (
  'declaration', 'bylaws', 'rules', 'budget', 'financial_report',
  'minutes', 'agenda', 'notice', 'insurance', 'contract',
  'reserve_study', 'inspection_report', 'resale_packet', 'other'
);

create type document_visibility as enum ('board_only', 'owners');

create type bank_line_status as enum ('unmatched', 'matched', 'ignored');

create type bank_match_method as enum ('auto', 'manual');

create type treasurer_packet_kind as enum ('treasurer_packet', 'handover_packet');

-- ---------------------------------------------------------------------------
-- documents (DATA_MODEL §10) — the vault's metadata table. Phase 4 builds
-- the upload UI and storage wiring; Phase 3 needs the table because a
-- reserve study points at its document. File bytes are Phase 4's problem;
-- storage_key is nullable until then. The whole vault is PII-bearing
-- storage: private, signed URLs only, never public links.
-- ---------------------------------------------------------------------------

create table public.documents (
  id uuid primary key default gen_random_uuid(),
  association_id uuid not null references public.associations (id) on delete cascade,
  category document_category not null,
  title text not null,
  storage_key text,
  visibility document_visibility not null default 'board_only',
  posted_at timestamptz not null default now(),
  redacted boolean not null default false,
  uploaded_by_user_id uuid references public.profiles (id) on delete set null,
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now()
);

create index documents_association_idx on public.documents (association_id);

create trigger documents_set_updated_at
  before update on public.documents
  for each row execute function public.set_updated_at();

-- ---------------------------------------------------------------------------
-- reserve_studies + reserve_components (DATA_MODEL §9)
-- We TRACK studies; we never prepare them (README bright line #4).
-- prepared_by names the licensed firm that did the work.
-- ---------------------------------------------------------------------------

create table public.reserve_studies (
  id uuid primary key default gen_random_uuid(),
  association_id uuid not null references public.associations (id) on delete cascade,
  study_type reserve_study_type not null default 'traditional',
  study_date date not null,
  next_due_date date,
  prepared_by text,
  document_id uuid references public.documents (id) on delete set null,
  created_by_user_id uuid references public.profiles (id) on delete set null,
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now(),
  check (next_due_date is null or next_due_date >= study_date)
);

create index reserve_studies_association_idx
  on public.reserve_studies (association_id);

create trigger reserve_studies_set_updated_at
  before update on public.reserve_studies
  for each row execute function public.set_updated_at();

-- A study's document must belong to the same association.
create or replace function public.check_study_document_association()
returns trigger
language plpgsql
as $$
declare
  doc_assoc uuid;
begin
  if new.document_id is null then
    return new;
  end if;
  select association_id into doc_assoc
  from public.documents where id = new.document_id;
  if doc_assoc is null or doc_assoc <> new.association_id then
    raise exception 'study document must belong to the study association'
      using errcode = 'check_violation';
  end if;
  return new;
end;
$$;

create trigger reserve_studies_document_same_association
  before insert or update on public.reserve_studies
  for each row execute function public.check_study_document_association();

create table public.reserve_components (
  id uuid primary key default gen_random_uuid(),
  association_id uuid not null references public.associations (id) on delete cascade,
  study_id uuid not null references public.reserve_studies (id) on delete cascade,
  name text not null,
  useful_life_years numeric(6,2) check (useful_life_years is null or useful_life_years >= 0),
  remaining_life_years numeric(6,2) check (remaining_life_years is null or remaining_life_years >= 0),
  replacement_cost numeric(12,2) check (replacement_cost is null or replacement_cost >= 0),
  required_balance numeric(12,2) not null default 0 check (required_balance >= 0),
  fund_id uuid references public.funds (id) on delete set null,
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now()
);

create index reserve_components_association_idx
  on public.reserve_components (association_id);
create index reserve_components_study_idx
  on public.reserve_components (study_id);

create trigger reserve_components_set_updated_at
  before update on public.reserve_components
  for each row execute function public.set_updated_at();

-- A component must agree with its study: same association, and its fund
-- (when it names one) must be a RESERVE fund of that association — a
-- component funded out of operating would quietly break the two pots.
create or replace function public.check_component_scope()
returns trigger
language plpgsql
as $$
declare
  study_assoc uuid;
  f record;
begin
  select association_id into study_assoc
  from public.reserve_studies where id = new.study_id;
  if study_assoc is null or study_assoc <> new.association_id then
    raise exception 'component association must match its study'
      using errcode = 'check_violation';
  end if;

  if new.fund_id is not null then
    select association_id, fund_type into f
    from public.funds where id = new.fund_id;
    if f is null or f.association_id <> new.association_id
       or f.fund_type <> 'reserve' then
      raise exception 'a reserve component''s fund must be a reserve fund of the same association'
        using errcode = 'check_violation';
    end if;
  end if;
  return new;
end;
$$;

create trigger reserve_components_check_scope
  before insert or update on public.reserve_components
  for each row execute function public.check_component_scope();

-- ---------------------------------------------------------------------------
-- Percent-funded views. "Actual" is the ledger: the sum of EVERY reserve
-- fund's balance (the system root plus component sub-funds — each fund's
-- balance is its own entries, so the roll-up never double-counts).
-- security_invoker, like the other balance views.
-- ---------------------------------------------------------------------------

create or replace view public.reserve_study_funding
  with (security_invoker = true) as
select
  s.id as study_id,
  s.association_id,
  count(c.id)::int as component_count,
  coalesce(sum(c.required_balance), 0)::numeric(12,2) as required_total
from public.reserve_studies s
left join public.reserve_components c on c.study_id = s.id
group by s.id, s.association_id;

create or replace view public.association_reserve_status
  with (security_invoker = true) as
with reserve_totals as (
  select association_id, coalesce(sum(balance), 0)::numeric(12,2) as reserve_balance
  from public.fund_balances
  where fund_type = 'reserve'
  group by association_id
),
latest_study as (
  select distinct on (s.association_id)
    s.association_id, s.id as study_id, s.study_type, s.study_date,
    s.next_due_date, f.required_total, f.component_count
  from public.reserve_studies s
  join public.reserve_study_funding f on f.study_id = s.id
  order by s.association_id, s.study_date desc, s.created_at desc
)
select
  a.id as association_id,
  coalesce(rt.reserve_balance, 0)::numeric(12,2) as reserve_balance,
  ls.study_id,
  ls.study_type,
  ls.study_date,
  ls.next_due_date,
  ls.component_count,
  ls.required_total,
  case
    when ls.study_id is null or ls.required_total is null
      or ls.required_total = 0 then null
    else round(coalesce(rt.reserve_balance, 0) * 100 / ls.required_total, 2)
  end as percent_funded,
  case
    when ls.study_id is null or ls.required_total is null then null
    else greatest(ls.required_total - coalesce(rt.reserve_balance, 0), 0)::numeric(12,2)
  end as shortfall,
  case
    when ls.study_id is null or ls.required_total is null
      or ls.required_total = 0 then null
    else coalesce(rt.reserve_balance, 0) < ls.required_total
  end as underfunded
from public.associations a
left join reserve_totals rt on rt.association_id = a.id
left join latest_study ls on ls.association_id = a.id;

-- ---------------------------------------------------------------------------
-- fund_transfers (DATA_MODEL §8) — the ONLY way money moves between
-- funds: an explicit, board-approved, ledgered pair of entries. The row
-- is the approval record; the two ledger entries (source_type
-- 'transfer', source_id = this row) are the movement. Transfers OUT of
-- reserve (reserve fund -> operating fund) are flagged in the packet:
-- in Florida they can carry statutory conditions.
-- ---------------------------------------------------------------------------

create table public.fund_transfers (
  id uuid primary key default gen_random_uuid(),
  association_id uuid not null references public.associations (id) on delete cascade,
  from_fund_id uuid not null references public.funds (id) on delete restrict,
  to_fund_id uuid not null references public.funds (id) on delete restrict,
  amount numeric(12,2) not null check (amount > 0),
  memo text not null default '',
  out_of_reserve boolean not null default false,
  created_by_user_id uuid references public.profiles (id) on delete set null,
  created_at timestamptz not null default now(),
  check (from_fund_id <> to_fund_id)
);

create index fund_transfers_association_idx
  on public.fund_transfers (association_id);

-- ---------------------------------------------------------------------------
-- fund_balance_cache + balance_verification_runs — Phase 1 derived all
-- balances from views and deferred any caching to Phase 3. This is that
-- cache: a denormalized mirror a fast dashboard MAY read, refreshed
-- only by refresh_fund_balance_cache, and verified against the ledger
-- by run_balance_verification. If the two ever disagree, the LEDGER is
-- right and the verification run says so, loudly, with both numbers.
-- ---------------------------------------------------------------------------

create table public.fund_balance_cache (
  fund_id uuid primary key references public.funds (id) on delete cascade,
  association_id uuid not null references public.associations (id) on delete cascade,
  cached_balance numeric(12,2) not null,
  refreshed_at timestamptz not null default now()
);

create index fund_balance_cache_association_idx
  on public.fund_balance_cache (association_id);

create table public.balance_verification_runs (
  id uuid primary key default gen_random_uuid(),
  association_id uuid not null references public.associations (id) on delete cascade,
  status reconciliation_status not null,
  funds_checked int not null default 0,
  funds_mismatched int not null default 0,
  details jsonb not null default '{}'::jsonb,
  created_by_user_id uuid references public.profiles (id) on delete set null,
  created_at timestamptz not null default now()
);

create index balance_verification_runs_association_idx
  on public.balance_verification_runs (association_id);

-- ---------------------------------------------------------------------------
-- Bank reconciliation (BUILD_ORDER Phase 3): statement CSV import,
-- line matching, runs. Amounts are signed from the BANK's perspective:
-- positive = money into the association's bank account, negative = out.
-- ---------------------------------------------------------------------------

create table public.bank_import_batches (
  id uuid primary key default gen_random_uuid(),
  association_id uuid not null references public.associations (id) on delete cascade,
  source text not null default 'csv_import',
  file_name text,
  line_count int not null default 0,
  total_in numeric(12,2) not null default 0,
  total_out numeric(12,2) not null default 0,
  imported_by_user_id uuid references public.profiles (id) on delete set null,
  created_at timestamptz not null default now()
);

create index bank_import_batches_association_idx
  on public.bank_import_batches (association_id);

create table public.bank_statement_lines (
  id uuid primary key default gen_random_uuid(),
  association_id uuid not null references public.associations (id) on delete cascade,
  import_batch_id uuid references public.bank_import_batches (id) on delete set null,
  posted_date date not null,
  description text not null,
  amount numeric(12,2) not null check (amount <> 0),
  external_ref text,
  status bank_line_status not null default 'unmatched',
  match_method bank_match_method,
  matched_payment_id uuid references public.payments (id) on delete set null,
  matched_ledger_entry_id uuid references public.ledger_entries (id) on delete set null,
  matched_by_user_id uuid references public.profiles (id) on delete set null,
  matched_at timestamptz,
  note text,
  created_at timestamptz not null default now(),
  check (status <> 'matched' or (matched_payment_id is not null or matched_ledger_entry_id is not null)),
  check (status = 'matched' or (matched_payment_id is null and matched_ledger_entry_id is null))
);

create index bank_statement_lines_association_idx
  on public.bank_statement_lines (association_id);
create index bank_statement_lines_status_idx
  on public.bank_statement_lines (association_id, status);

-- A payment or ledger entry can be claimed by at most one bank line:
-- the same dollar cannot reconcile twice.
create unique index bank_lines_one_match_per_payment
  on public.bank_statement_lines (matched_payment_id)
  where matched_payment_id is not null;
create unique index bank_lines_one_match_per_entry
  on public.bank_statement_lines (matched_ledger_entry_id)
  where matched_ledger_entry_id is not null;

create table public.bank_reconciliation_runs (
  id uuid primary key default gen_random_uuid(),
  association_id uuid not null references public.associations (id) on delete cascade,
  period_from date,
  period_to date,
  statement_in numeric(12,2) not null default 0,
  statement_out numeric(12,2) not null default 0,
  lines_total int not null default 0,
  lines_matched int not null default 0,
  lines_ignored int not null default 0,
  lines_unmatched int not null default 0,
  status reconciliation_status not null,
  details jsonb not null default '{}'::jsonb,
  created_by_user_id uuid references public.profiles (id) on delete set null,
  created_at timestamptz not null default now()
);

create index bank_reconciliation_runs_association_idx
  on public.bank_reconciliation_runs (association_id);

-- ---------------------------------------------------------------------------
-- treasurer_packets (BUILD_ORDER Phase 3) — one-click, frozen snapshot
-- of the whole picture: fund balances, ledger summary, budget vs
-- actual, delinquency ageing, roster, reserve status, reserve-out
-- transfers, unmatched bank items. The handover kind adds the board
-- roster, connection status, and a handover checklist — the packet a
-- new treasurer takes over with. (The full machine-readable data
-- export — ZIP of CSVs — is Phase 5; the packet is the readable book.)
-- ---------------------------------------------------------------------------

create table public.treasurer_packets (
  id uuid primary key default gen_random_uuid(),
  association_id uuid not null references public.associations (id) on delete cascade,
  kind treasurer_packet_kind not null default 'treasurer_packet',
  period_from date,
  period_to date,
  snapshot jsonb not null,
  generated_by_user_id uuid references public.profiles (id) on delete set null,
  created_at timestamptz not null default now()
);

create index treasurer_packets_association_idx
  on public.treasurer_packets (association_id);

-- ---------------------------------------------------------------------------
-- audit_log (DATA_MODEL §15) — append-only. Covers the Phase 3
-- money-adjacent actions (transfers, packet generation, bank imports
-- and matches, verification runs); the ledger itself remains the audit
-- trail for postings. No UPDATE or DELETE path exists for any role.
-- ---------------------------------------------------------------------------

create table public.audit_log (
  id uuid primary key default gen_random_uuid(),
  association_id uuid not null references public.associations (id) on delete cascade,
  actor_user_id uuid references public.profiles (id) on delete set null,
  action text not null,
  entity_type text not null,
  entity_id uuid,
  details jsonb not null default '{}'::jsonb,
  created_at timestamptz not null default now()
);

create index audit_log_association_idx
  on public.audit_log (association_id, created_at desc);

create or replace function public.block_audit_mutation()
returns trigger
language plpgsql
as $$
begin
  raise exception 'audit_log is append-only'
    using errcode = 'check_violation';
end;
$$;

create trigger audit_log_no_update
  before update on public.audit_log
  for each row execute function public.block_audit_mutation();

create trigger audit_log_no_delete
  before delete on public.audit_log
  for each row execute function public.block_audit_mutation();

revoke update, delete on public.audit_log from public, anon, authenticated;
