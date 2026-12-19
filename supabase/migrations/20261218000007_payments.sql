-- DuesLedger — Migration 07: payments, Stripe event inbox, autopay,
-- reminder drafts, reconciliation runs (Phase 2; DATA_MODEL §6 + §14/§15
-- machinery for the money path).
--
-- Design rules carried over from Phase 1:
-- * The platform NEVER holds funds. A payment row is a reconciled mirror
--   of a Stripe object on the ASSOCIATION's own Connect account; the only
--   Stripe identifiers stored are the account id and object ids.
-- * Ledger posting happens exactly once per payment, enforced in the
--   database (partial unique indexes below + the state machine in
--   migration 08), not by hoping the webhook fires once.
-- * Processing fees are passed through at Stripe's actual cost and the
--   disclosure is provable: a Stripe payment cannot exist without
--   fee_disclosed_at (the moment the cost was shown to the payer).

-- ---------------------------------------------------------------------------
-- Enums
-- ---------------------------------------------------------------------------

-- DATA_MODEL §6 lists pending/succeeded/failed/returned/refunded;
-- 'processing' and 'canceled' are added for the real Stripe lifecycle
-- (an ACH debit sits in processing for days before it succeeds).
create type payment_status as enum (
  'pending', 'processing', 'succeeded', 'failed', 'returned', 'refunded', 'canceled'
);

create type payment_method as enum ('ach', 'card', 'check', 'cash', 'other');

create type autopay_status as enum ('active', 'paused', 'cancelled', 'failed');

create type reminder_kind as enum ('payment_reminder', 'late_fee_notice');

create type reminder_draft_status as enum ('draft', 'sent', 'discarded');

create type reconciliation_status as enum ('matched', 'mismatch');

-- ---------------------------------------------------------------------------
-- associations: cards are OFF unless the board turns them on
-- (README pricing: "Cards are off by default").
-- ---------------------------------------------------------------------------

alter table public.associations
  add column cards_enabled boolean not null default false;

-- ---------------------------------------------------------------------------
-- payments (DATA_MODEL §6)
-- amount = the gross total the payer paid (dues + processing fee).
-- The dues portion (amount - processing_fee) is what posts to the ledger.
-- ---------------------------------------------------------------------------

create table public.payments (
  id uuid primary key default gen_random_uuid(),
  association_id uuid not null references public.associations (id) on delete cascade,
  unit_id uuid not null references public.units (id) on delete restrict,
  owner_id uuid references public.owners (id) on delete set null,
  charge_id uuid references public.charges (id) on delete set null,
  method payment_method not null,
  stripe_payment_intent_id text,
  stripe_checkout_session_id text,
  stripe_connect_account_id text,
  amount numeric(12,2) not null check (amount > 0),
  processing_fee numeric(12,2) not null default 0 check (processing_fee >= 0),
  fee_disclosed_at timestamptz,
  status payment_status not null default 'pending',
  failure_code text,
  failure_reason text,
  is_autopay boolean not null default false,
  posted_at timestamptz,
  received_at timestamptz,
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now(),
  check (processing_fee <= amount),
  -- The fee disclosure is not a courtesy, it is a launch rule: no Stripe
  -- payment exists unless the cost was shown to the payer first.
  check (stripe_payment_intent_id is null or fee_disclosed_at is not null)
);

create index payments_association_idx on public.payments (association_id);
create index payments_unit_idx on public.payments (unit_id);
create index payments_charge_idx on public.payments (charge_id);

-- Idempotency anchor #1: one row per Stripe PaymentIntent per connected
-- account. A retried "create payment" can never mint a second row for
-- the same intent.
create unique index payments_one_row_per_intent
  on public.payments (stripe_connect_account_id, stripe_payment_intent_id)
  where stripe_payment_intent_id is not null;

create unique index payments_one_row_per_checkout_session
  on public.payments (stripe_checkout_session_id)
  where stripe_checkout_session_id is not null;

create trigger payments_set_updated_at
  before update on public.payments
  for each row execute function public.set_updated_at();

-- ---------------------------------------------------------------------------
-- payment_allocations — how much of one payment covered which charge.
-- Written once, at posting time (migration 08). A charge's paid amount is
-- the sum of allocations from payments CURRENTLY in 'succeeded' status,
-- so an ACH return automatically un-covers its charges when the payment
-- leaves 'succeeded' — no allocation rows are ever edited or deleted.
-- ---------------------------------------------------------------------------

create table public.payment_allocations (
  id uuid primary key default gen_random_uuid(),
  association_id uuid not null references public.associations (id) on delete cascade,
  payment_id uuid not null references public.payments (id) on delete cascade,
  charge_id uuid not null references public.charges (id) on delete cascade,
  unit_id uuid not null references public.units (id) on delete cascade,
  amount numeric(12,2) not null check (amount > 0),
  created_at timestamptz not null default now(),
  unique (payment_id, charge_id)
);

create index payment_allocations_charge_idx on public.payment_allocations (charge_id);
create index payment_allocations_payment_idx on public.payment_allocations (payment_id);

-- ---------------------------------------------------------------------------
-- stripe_events — the webhook inbox. Stripe delivers at least once and
-- retries for days; the event id is the primary key, so a duplicate
-- delivery conflicts on insert and is acknowledged without reprocessing.
-- The raw payload is kept for audit and for reconciliation debugging.
-- ---------------------------------------------------------------------------

create table public.stripe_events (
  id text primary key, -- the Stripe event id, 'evt_...'
  event_type text not null,
  connect_account_id text,
  payment_intent_id text,
  payload jsonb not null,
  processing_status text not null default 'received'
    check (processing_status in ('received', 'processed', 'ignored', 'failed')),
  error text,
  received_at timestamptz not null default now(),
  processed_at timestamptz
);

create index stripe_events_payment_intent_idx
  on public.stripe_events (payment_intent_id)
  where payment_intent_id is not null;

-- ---------------------------------------------------------------------------
-- autopay_enrollments — one ACTIVE enrollment per unit. The Stripe
-- customer + payment method live on the association's Connect account;
-- we store ids only, never bank/card details.
-- ---------------------------------------------------------------------------

create table public.autopay_enrollments (
  id uuid primary key default gen_random_uuid(),
  association_id uuid not null references public.associations (id) on delete cascade,
  unit_id uuid not null references public.units (id) on delete cascade,
  owner_id uuid not null references public.owners (id) on delete cascade,
  stripe_customer_id text not null,
  stripe_payment_method_id text not null,
  method payment_method not null check (method in ('ach', 'card')),
  status autopay_status not null default 'active',
  consent_at timestamptz not null default now(),
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now()
);

create index autopay_enrollments_association_idx
  on public.autopay_enrollments (association_id);

create unique index autopay_one_active_per_unit
  on public.autopay_enrollments (unit_id)
  where status = 'active';

create trigger autopay_enrollments_set_updated_at
  before update on public.autopay_enrollments
  for each row execute function public.set_updated_at();

-- ---------------------------------------------------------------------------
-- reminder_drafts — delinquency reminders are DRAFTS a board member
-- reviews and sends. Bright line (README): DuesLedger never generates
-- lien or collections legal letters, and nothing legal is automated.
-- A draft becomes 'sent' only when a board member marks it sent.
-- ---------------------------------------------------------------------------

create table public.reminder_drafts (
  id uuid primary key default gen_random_uuid(),
  association_id uuid not null references public.associations (id) on delete cascade,
  unit_id uuid not null references public.units (id) on delete cascade,
  owner_id uuid references public.owners (id) on delete set null,
  charge_id uuid references public.charges (id) on delete set null,
  kind reminder_kind not null default 'payment_reminder',
  subject text not null,
  body text not null,
  status reminder_draft_status not null default 'draft',
  created_by_user_id uuid references public.profiles (id) on delete set null,
  sent_at timestamptz,
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now(),
  check (status <> 'sent' or sent_at is not null)
);

create index reminder_drafts_association_idx
  on public.reminder_drafts (association_id);

create trigger reminder_drafts_set_updated_at
  before update on public.reminder_drafts
  for each row execute function public.set_updated_at();

-- ---------------------------------------------------------------------------
-- reconciliation_runs — one row per comparison of the Stripe-side mirror
-- (payments table) against the ledger. A mismatch is a first-class,
-- stored result, never a silent drift (money-path checklist #3/#8).
-- ---------------------------------------------------------------------------

create table public.reconciliation_runs (
  id uuid primary key default gen_random_uuid(),
  association_id uuid not null references public.associations (id) on delete cascade,
  period_from date,
  period_to date,
  mirror_total numeric(12,2) not null, -- Σ(amount - fee) of posted, succeeded payments
  ledger_total numeric(12,2) not null, -- -Σ ledger entries with source_type 'payment'
  difference numeric(12,2) not null,   -- ledger_total - mirror_total
  status reconciliation_status not null,
  details jsonb not null default '{}'::jsonb,
  created_by_user_id uuid references public.profiles (id) on delete set null,
  created_at timestamptz not null default now()
);

create index reconciliation_runs_association_idx
  on public.reconciliation_runs (association_id);

-- ---------------------------------------------------------------------------
-- Idempotency anchors #2: the ledger itself refuses a second posting.
-- These partial unique indexes make "posts exactly once" a database
-- fact even if application code is retried, raced, or replayed.
-- ---------------------------------------------------------------------------

-- One dues-charge posting per charge per fund.
create unique index ledger_one_dues_charge_posting
  on public.ledger_entries (source_id, fund_id)
  where source_type = 'charge' and entry_type = 'dues_charge';

-- One payment posting per payment per fund.
create unique index ledger_one_payment_posting
  on public.ledger_entries (source_id, fund_id)
  where source_type = 'payment' and entry_type = 'payment';

-- One late fee per charge, ever. A re-run of the late-fee job is a no-op.
create unique index ledger_one_late_fee_per_charge
  on public.ledger_entries (source_id)
  where source_type = 'charge' and entry_type = 'late_fee';

-- An entry can be reversed at most once.
create unique index ledger_one_reversal_per_entry
  on public.ledger_entries (reverses_entry_id)
  where reverses_entry_id is not null;
