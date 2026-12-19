-- DuesLedger — Migration 04: roster import batches (DATA_MODEL §14)
--
-- The sign-off gate: uploaded rows land ONLY in import_rows (staging).
-- Nothing reaches units / owners / ledger_entries until a batch has been
-- signed off by a board member AND committed via the commit_import_batch
-- RPC (migration 06), which refuses any batch that is not in
-- 'signed_off' status. Opening balances enter the books as
-- opening_balance ledger entries at commit time — never before.

create type import_source as enum ('founder_white_glove', 'csv');

create type import_batch_status as enum (
  'in_review',   -- rows staged, treasurer reviewing the preview
  'signed_off',  -- a board member has attested the batch is correct
  'committed',   -- units/owners created, opening balances posted
  'rejected'     -- board declined the batch; rows stay staged for audit
);

create table public.import_batches (
  id uuid primary key default gen_random_uuid(),
  association_id uuid not null references public.associations (id) on delete cascade,
  source import_source not null default 'csv',
  file_name text,
  status import_batch_status not null default 'in_review',
  total_rows int not null default 0,
  error_rows int not null default 0,
  warning_rows int not null default 0,
  created_by_user_id uuid references public.profiles (id) on delete set null,
  treasurer_signoff_at timestamptz,
  signed_off_by_user_id uuid references public.profiles (id) on delete set null,
  committed_at timestamptz,
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now(),
  check (status <> 'signed_off' or treasurer_signoff_at is not null),
  check (status <> 'committed' or committed_at is not null)
);

create index import_batches_association_idx on public.import_batches (association_id);

create trigger import_batches_set_updated_at
  before update on public.import_batches
  for each row execute function public.set_updated_at();

-- Staged rows. Parsed fields are nullable because a messy CSV row may be
-- missing pieces; errors/warnings carry the per-row report the preview
-- screen shows. Rows with errors can be staged and reviewed, but the
-- commit RPC skips nothing silently: a batch with error rows cannot be
-- committed until the errors are resolved by re-upload (Phase 1 keeps
-- correction simple: fix the CSV, reject the batch, upload a new one).
create table public.import_rows (
  id uuid primary key default gen_random_uuid(),
  batch_id uuid not null references public.import_batches (id) on delete cascade,
  row_number int not null,
  unit_label text,
  owner_name text,
  email citext,
  phone text,
  mailing_address text,
  opening_balance numeric(12,2),
  raw jsonb not null default '{}'::jsonb,
  errors jsonb not null default '[]'::jsonb,   -- hard problems (block commit)
  warnings jsonb not null default '[]'::jsonb, -- soft problems (allowed)
  created_unit_id uuid references public.units (id) on delete set null,
  created_owner_id uuid references public.owners (id) on delete set null,
  created_at timestamptz not null default now(),
  unique (batch_id, row_number)
);

create index import_rows_batch_idx on public.import_rows (batch_id);
