-- DuesLedger — Migration 02: units, owners, dues schedules, funds, charges
-- (DATA_MODEL §§3, 4, 5, 8, and the charges supporting table from §7)

-- ---------------------------------------------------------------------------
-- units (DATA_MODEL §3)
-- current_balance is NOT stored here: it is derived from ledger_entries
-- (see the unit_balances view in migration 03), so it can never drift.
-- ---------------------------------------------------------------------------

create table public.units (
  id uuid primary key default gen_random_uuid(),
  association_id uuid not null references public.associations (id) on delete cascade,
  unit_label text not null,
  building text,
  stories int,
  dues_amount_override numeric(12,2),
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now(),
  unique (association_id, unit_label)
);

create index units_association_idx on public.units (association_id);

create trigger units_set_updated_at
  before update on public.units
  for each row execute function public.set_updated_at();

-- Keep associations.unit_count in step with the units table.
create or replace function public.sync_association_unit_count()
returns trigger
language plpgsql
as $$
begin
  if tg_op = 'INSERT' then
    update public.associations
    set unit_count = (select count(*) from public.units u where u.association_id = new.association_id)
    where id = new.association_id;
    return new;
  elsif tg_op = 'DELETE' then
    update public.associations
    set unit_count = (select count(*) from public.units u where u.association_id = old.association_id)
    where id = old.association_id;
    return old;
  end if;
  return null;
end;
$$;

create trigger units_sync_count
  after insert or delete on public.units
  for each row execute function public.sync_association_unit_count();

-- ---------------------------------------------------------------------------
-- owners (DATA_MODEL §4) — a party attached to a unit over time.
-- Ownership history is rows: ownership_end null = current owner.
-- PII: display_name, email, phone, mailing_address.
-- ---------------------------------------------------------------------------

create table public.owners (
  id uuid primary key default gen_random_uuid(),
  association_id uuid not null references public.associations (id) on delete cascade,
  unit_id uuid not null references public.units (id) on delete cascade,
  display_name text not null,
  email citext,
  phone text,
  mailing_address text,
  ownership_start date not null default current_date,
  ownership_end date,
  portal_user_id uuid references public.profiles (id) on delete set null,
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now(),
  check (ownership_end is null or ownership_end >= ownership_start)
);

create index owners_association_idx on public.owners (association_id);
create index owners_unit_idx on public.owners (unit_id);

-- At most one current owner per unit.
create unique index owners_one_current_per_unit
  on public.owners (unit_id)
  where ownership_end is null;

create trigger owners_set_updated_at
  before update on public.owners
  for each row execute function public.set_updated_at();

-- ---------------------------------------------------------------------------
-- dues_schedules (DATA_MODEL §5)
-- Changing dues creates a new schedule; history is never edited in place
-- (effective_to closes the old row).
-- ---------------------------------------------------------------------------

create table public.dues_schedules (
  id uuid primary key default gen_random_uuid(),
  association_id uuid not null references public.associations (id) on delete cascade,
  name text not null,
  amount_per_unit numeric(12,2) not null check (amount_per_unit >= 0),
  cadence dues_cadence not null default 'monthly',
  operating_portion numeric(12,2) not null check (operating_portion >= 0),
  reserve_portion numeric(12,2) not null check (reserve_portion >= 0),
  effective_from date not null default current_date,
  effective_to date,
  late_fee_rule jsonb not null default '{}'::jsonb,
  special_assessment boolean not null default false,
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now(),
  check (effective_to is null or effective_to >= effective_from),
  check (operating_portion + reserve_portion = amount_per_unit)
);

create index dues_schedules_association_idx on public.dues_schedules (association_id);

create trigger dues_schedules_set_updated_at
  before update on public.dues_schedules
  for each row execute function public.set_updated_at();

-- ---------------------------------------------------------------------------
-- funds (DATA_MODEL §8) — operating + reserve roots are system rows,
-- created by the create_association RPC (migration 06); they cannot be
-- deleted (no DELETE policy in migration 05, plus the trigger below).
-- balance is derived from ledger_entries (fund_balances view, migration 03).
-- ---------------------------------------------------------------------------

create table public.funds (
  id uuid primary key default gen_random_uuid(),
  association_id uuid not null references public.associations (id) on delete cascade,
  fund_type fund_type not null,
  name text not null,
  parent_fund_id uuid references public.funds (id) on delete restrict,
  is_system boolean not null default false,
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now(),
  unique (association_id, name)
);

create index funds_association_idx on public.funds (association_id);

-- Exactly one system operating root and one system reserve root per association.
create unique index funds_one_system_operating
  on public.funds (association_id)
  where is_system and fund_type = 'operating' and parent_fund_id is null;

create unique index funds_one_system_reserve
  on public.funds (association_id)
  where is_system and fund_type = 'reserve' and parent_fund_id is null;

create trigger funds_set_updated_at
  before update on public.funds
  for each row execute function public.set_updated_at();

create or replace function public.protect_system_funds()
returns trigger
language plpgsql
as $$
begin
  if tg_op = 'DELETE' and old.is_system then
    raise exception 'system funds cannot be deleted' using errcode = 'check_violation';
  end if;
  if tg_op = 'UPDATE' and old.is_system
     and (new.fund_type <> old.fund_type or new.is_system <> old.is_system) then
    raise exception 'system fund type cannot be changed' using errcode = 'check_violation';
  end if;
  if tg_op = 'DELETE' then
    return old;
  end if;
  return new;
end;
$$;

create trigger funds_protect_system
  before update or delete on public.funds
  for each row execute function public.protect_system_funds();

-- A child fund must belong to the same association as its parent.
create or replace function public.check_fund_parent_association()
returns trigger
language plpgsql
as $$
declare
  parent_assoc uuid;
begin
  if new.parent_fund_id is null then
    return new;
  end if;
  select association_id into parent_assoc from public.funds where id = new.parent_fund_id;
  if parent_assoc is null or parent_assoc <> new.association_id then
    raise exception 'parent fund must belong to the same association'
      using errcode = 'check_violation';
  end if;
  return new;
end;
$$;

create trigger funds_parent_same_association
  before insert or update on public.funds
  for each row execute function public.check_fund_parent_association();

-- ---------------------------------------------------------------------------
-- charges (DATA_MODEL §7 supporting table) — generated from dues_schedules
-- per period. Charge generation itself is Phase 2; the table lands now
-- because ledger entries reference charges as their source.
-- ---------------------------------------------------------------------------

create type charge_status as enum ('open', 'paid', 'partially_paid', 'written_off');

create table public.charges (
  id uuid primary key default gen_random_uuid(),
  association_id uuid not null references public.associations (id) on delete cascade,
  unit_id uuid not null references public.units (id) on delete cascade,
  schedule_id uuid references public.dues_schedules (id) on delete set null,
  period text not null, -- e.g. '2027-01' for monthly, '2027-Q1' for quarterly
  amount numeric(12,2) not null check (amount >= 0),
  operating_portion numeric(12,2) not null check (operating_portion >= 0),
  reserve_portion numeric(12,2) not null check (reserve_portion >= 0),
  due_date date not null,
  status charge_status not null default 'open',
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now(),
  unique (unit_id, period, schedule_id),
  check (operating_portion + reserve_portion = amount)
);

create index charges_association_idx on public.charges (association_id);
create index charges_unit_idx on public.charges (unit_id);

create trigger charges_set_updated_at
  before update on public.charges
  for each row execute function public.set_updated_at();
