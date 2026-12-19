-- DuesLedger — Migration 03: the immutable ledger (DATA_MODEL §7)
--
-- Sign convention (from DATA_MODEL §7): amounts are signed against the
-- unit balance — dues charges and late fees are +, payments are −.
-- A unit's balance = Σ entries naming that unit (what the unit owes).
-- A fund's balance  = Σ entries naming that fund (its book balance,
-- opening cash + accrued charges − payments applied).
--
-- Immutability is enforced three ways:
--   1. UPDATE/DELETE privileges are revoked from every API role.
--   2. A BEFORE UPDATE/DELETE trigger raises for ANY role (including
--      service_role), so there is no back door short of a migration.
--   3. Corrections are new rows: entry_type = 'reversal' with
--      reverses_entry_id pointing at the original, which is never touched.

create type ledger_entry_type as enum (
  'dues_charge', 'payment', 'late_fee', 'expense',
  'transfer', 'adjustment', 'reversal', 'opening_balance'
);

create table public.ledger_entries (
  id uuid primary key default gen_random_uuid(),
  association_id uuid not null references public.associations (id) on delete cascade,
  fund_id uuid not null references public.funds (id) on delete restrict,
  unit_id uuid references public.units (id) on delete restrict,
  entry_type ledger_entry_type not null,
  amount numeric(12,2) not null,
  memo text not null default '',
  source_type text, -- 'payment' | 'charge' | 'import_batch' | 'seed' | 'manual' | ...
  source_id uuid,
  reverses_entry_id uuid references public.ledger_entries (id) on delete restrict,
  created_by_user_id uuid references public.profiles (id) on delete set null,
  created_at timestamptz not null default now(),
  -- A reversal must point at the entry it reverses; nothing else may.
  check ((entry_type = 'reversal') = (reverses_entry_id is not null))
  -- Deliberately NO updated_at: there are no updates.
);

create index ledger_association_idx on public.ledger_entries (association_id);
create index ledger_fund_idx on public.ledger_entries (fund_id);
create index ledger_unit_idx on public.ledger_entries (unit_id);
create index ledger_reverses_idx on public.ledger_entries (reverses_entry_id);

-- --- Immutability -----------------------------------------------------------

create or replace function public.block_ledger_mutation()
returns trigger
language plpgsql
as $$
begin
  raise exception 'ledger_entries are immutable: corrections are reversal entries'
    using errcode = 'check_violation';
end;
$$;

create trigger ledger_entries_no_update
  before update on public.ledger_entries
  for each row execute function public.block_ledger_mutation();

create trigger ledger_entries_no_delete
  before delete on public.ledger_entries
  for each row execute function public.block_ledger_mutation();

revoke update, delete on public.ledger_entries from public, anon, authenticated;

-- --- Cross-row integrity ----------------------------------------------------
-- The fund and unit named on an entry must belong to the entry's
-- association, and a reversal must target an entry in the same
-- association and the same fund (DATA_MODEL §7 invariant).

create or replace function public.check_ledger_entry_scope()
returns trigger
language plpgsql
as $$
declare
  fund_assoc uuid;
  unit_assoc uuid;
  target record;
begin
  select association_id into fund_assoc from public.funds where id = new.fund_id;
  if fund_assoc is null or fund_assoc <> new.association_id then
    raise exception 'ledger entry fund must belong to the entry association'
      using errcode = 'check_violation';
  end if;

  if new.unit_id is not null then
    select association_id into unit_assoc from public.units where id = new.unit_id;
    if unit_assoc is null or unit_assoc <> new.association_id then
      raise exception 'ledger entry unit must belong to the entry association'
        using errcode = 'check_violation';
    end if;
  end if;

  if new.entry_type = 'reversal' then
    select association_id, fund_id, entry_type into target
    from public.ledger_entries where id = new.reverses_entry_id;
    if target is null then
      raise exception 'reversal target does not exist' using errcode = 'check_violation';
    end if;
    if target.association_id <> new.association_id or target.fund_id <> new.fund_id then
      raise exception 'a reversal must reference an entry in the same association and fund'
        using errcode = 'check_violation';
    end if;
    if target.entry_type = 'reversal' then
      raise exception 'a reversal cannot reverse another reversal'
        using errcode = 'check_violation';
    end if;
  end if;

  return new;
end;
$$;

create trigger ledger_entries_check_scope
  before insert on public.ledger_entries
  for each row execute function public.check_ledger_entry_scope();

-- --- Derived balances --------------------------------------------------------
-- security_invoker so RLS on ledger_entries applies to the querying user.

create or replace view public.fund_balances
  with (security_invoker = true) as
select
  f.association_id,
  f.id as fund_id,
  f.fund_type,
  f.name,
  f.parent_fund_id,
  f.is_system,
  coalesce(sum(le.amount), 0)::numeric(12,2) as balance
from public.funds f
left join public.ledger_entries le on le.fund_id = f.id
group by f.association_id, f.id, f.fund_type, f.name, f.parent_fund_id, f.is_system;

create or replace view public.unit_balances
  with (security_invoker = true) as
select
  u.association_id,
  u.id as unit_id,
  u.unit_label,
  coalesce(sum(le.amount), 0)::numeric(12,2) as balance
from public.units u
left join public.ledger_entries le on le.unit_id = u.id
group by u.association_id, u.id, u.unit_label;
