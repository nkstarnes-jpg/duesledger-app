-- DuesLedger — Migration 13: Phase 4 schema — votes & ballots, expense
-- records, document-vault file metadata, check numbers on payments
-- (BUILD_ORDER Phase 4; DATA_MODEL §§6, 10, 13).
--
-- Design rules carried over from Phases 1–3:
-- * The ledger stays the only books. An expense is a small record that
--   POINTS at its ledger entry; the money movement itself is a normal
--   immutable 'expense' ledger entry, corrected only by a reversal.
-- * A ballot is stored per UNIT (DATA_MODEL §13): one unit, one vote,
--   whoever the current owner is casts it. The unique index below is
--   the one-vote enforcement — application code cannot race past it.
-- * Documents gain the file metadata the vault UI needs. File BYTES live
--   in Supabase Storage (migration 14); this table stays the metadata
--   of record, exactly as Phase 3 left it.

-- ---------------------------------------------------------------------------
-- votes + ballots (DATA_MODEL §13)
-- ---------------------------------------------------------------------------

create type vote_status as enum ('draft', 'open', 'closed');

create table public.votes (
  id uuid primary key default gen_random_uuid(),
  association_id uuid not null references public.associations (id) on delete cascade,
  question text not null,
  options jsonb not null,
  status vote_status not null default 'draft',
  opens_at timestamptz,
  closes_at timestamptz,
  -- DATA_MODEL §13: eligibility_rule — the bylaws' delinquency filter.
  -- When true, a unit carrying a balance cannot cast a ballot.
  exclude_delinquent boolean not null default false,
  created_by_user_id uuid references public.profiles (id) on delete set null,
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now(),
  check (jsonb_typeof(options) = 'array'
         and jsonb_array_length(options) between 2 and 10),
  check (closes_at is null or opens_at is null or closes_at > opens_at)
);

create index votes_association_idx on public.votes (association_id);

create trigger votes_set_updated_at
  before update on public.votes
  for each row execute function public.set_updated_at();

create table public.ballots (
  id uuid primary key default gen_random_uuid(),
  association_id uuid not null references public.associations (id) on delete cascade,
  vote_id uuid not null references public.votes (id) on delete cascade,
  unit_id uuid not null references public.units (id) on delete restrict,
  choice text not null,
  cast_by_user_id uuid references public.profiles (id) on delete set null,
  cast_at timestamptz not null default now(),
  -- One unit, one ballot. A second cast — by the same owner, a second
  -- owner of the same unit, or a retried request — conflicts here.
  unique (vote_id, unit_id)
);

create index ballots_vote_idx on public.ballots (vote_id);
create index ballots_association_idx on public.ballots (association_id);

-- ---------------------------------------------------------------------------
-- expenses — the treasurer's expense record. The ledger entry it points
-- at is the money; this row is the who/what/why around it (vendor,
-- category, date the bill was for, the receipt in the vault).
-- ---------------------------------------------------------------------------

create table public.expenses (
  id uuid primary key default gen_random_uuid(),
  association_id uuid not null references public.associations (id) on delete cascade,
  fund_id uuid not null references public.funds (id) on delete restrict,
  amount numeric(12,2) not null check (amount > 0),
  category text not null default 'general',
  vendor text,
  expense_date date not null default current_date,
  notes text not null default '',
  receipt_document_id uuid references public.documents (id) on delete set null,
  ledger_entry_id uuid references public.ledger_entries (id) on delete restrict,
  reversal_entry_id uuid references public.ledger_entries (id) on delete restrict,
  created_by_user_id uuid references public.profiles (id) on delete set null,
  created_at timestamptz not null default now()
);

create index expenses_association_idx on public.expenses (association_id);
create index expenses_fund_idx on public.expenses (fund_id);

-- The receipt and the ledger links must stay inside the expense's own
-- association/fund — the same cross-row scope rule the ledger enforces.
create or replace function public.check_expense_scope()
returns trigger
language plpgsql
as $$
declare
  fund_assoc uuid;
  doc_assoc uuid;
  entry_assoc uuid;
begin
  select association_id into fund_assoc from public.funds where id = new.fund_id;
  if fund_assoc is null or fund_assoc <> new.association_id then
    raise exception 'expense fund must belong to the expense association'
      using errcode = 'check_violation';
  end if;

  if new.receipt_document_id is not null then
    select association_id into doc_assoc
    from public.documents where id = new.receipt_document_id;
    if doc_assoc is null or doc_assoc <> new.association_id then
      raise exception 'receipt document must belong to the expense association'
        using errcode = 'check_violation';
    end if;
  end if;

  if new.ledger_entry_id is not null then
    select association_id into entry_assoc
    from public.ledger_entries where id = new.ledger_entry_id;
    if entry_assoc is null or entry_assoc <> new.association_id then
      raise exception 'expense ledger entry must belong to the expense association'
        using errcode = 'check_violation';
    end if;
  end if;

  return new;
end;
$$;

create trigger expenses_check_scope
  before insert or update on public.expenses
  for each row execute function public.check_expense_scope();

-- ---------------------------------------------------------------------------
-- documents — vault file metadata + the redaction attestation
-- (BUILD_ORDER Phase 4: "a redaction-attestation step before anything
-- flips to owner-visible"). The attestation is enforced by the
-- set_document_visibility RPC (migration 14), which is the only path
-- the app uses to publish a document to owners.
-- ---------------------------------------------------------------------------

alter table public.documents
  add column file_name text,
  add column content_type text,
  add column size_bytes bigint check (size_bytes is null or size_bytes >= 0),
  add column redaction_attested_at timestamptz,
  add column redaction_attested_by_user_id uuid
    references public.profiles (id) on delete set null;

-- ---------------------------------------------------------------------------
-- payments — a paper check has a number; the treasurer writes it on the
-- roster the day it arrives, and it belongs on the payment record so a
-- bounced check can be found again in seconds.
-- ---------------------------------------------------------------------------

alter table public.payments
  add column check_number text;
