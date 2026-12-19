-- DuesLedger — Migration 05: Row Level Security
--
-- Rule zero (DATA_MODEL ground rules + money-path checklist #7): one
-- association can never read or infer another association's data. Every
-- tenant table carries association_id and every policy is built from the
-- two helpers below. There are deliberately NO policies for the anon role:
-- nothing in this product is public.

-- ---------------------------------------------------------------------------
-- Helpers (security definer so policies don't recurse into memberships RLS)
-- ---------------------------------------------------------------------------

create or replace function public.is_association_member(assoc uuid)
returns boolean
language sql
stable
security definer
set search_path = public
as $$
  select exists (
    select 1 from public.memberships m
    where m.association_id = assoc
      and m.user_id = auth.uid()
  );
$$;

create or replace function public.is_association_board_member(assoc uuid)
returns boolean
language sql
stable
security definer
set search_path = public
as $$
  select exists (
    select 1 from public.memberships m
    where m.association_id = assoc
      and m.user_id = auth.uid()
      and public.is_board_role(m.role)
  );
$$;

create or replace function public.is_association_bookkeeper(assoc uuid)
returns boolean
language sql
stable
security definer
set search_path = public
as $$
  select exists (
    select 1 from public.memberships m
    where m.association_id = assoc
      and m.user_id = auth.uid()
      and (public.is_board_role(m.role) or m.role = 'bookkeeper_view')
  );
$$;

-- True when the caller is the current owner of the given unit (portal access).
create or replace function public.is_unit_owner(unit uuid)
returns boolean
language sql
stable
security definer
set search_path = public
as $$
  select exists (
    select 1 from public.owners o
    where o.unit_id = unit
      and o.portal_user_id = auth.uid()
      and o.ownership_end is null
  );
$$;

-- ---------------------------------------------------------------------------
-- profiles
-- ---------------------------------------------------------------------------

alter table public.profiles enable row level security;

create policy profiles_select_self_or_comember on public.profiles
  for select to authenticated
  using (
    id = auth.uid()
    or exists (
      select 1
      from public.memberships mine
      join public.memberships theirs
        on theirs.association_id = mine.association_id
      where mine.user_id = auth.uid()
        and theirs.user_id = profiles.id
    )
  );

create policy profiles_update_self on public.profiles
  for update to authenticated
  using (id = auth.uid())
  with check (id = auth.uid());

-- ---------------------------------------------------------------------------
-- associations — created only via the create_association RPC (migration 06)
-- ---------------------------------------------------------------------------

alter table public.associations enable row level security;

create policy associations_select_member on public.associations
  for select to authenticated
  using (public.is_association_member(id));

create policy associations_update_board on public.associations
  for update to authenticated
  using (public.is_association_board_member(id))
  with check (public.is_association_board_member(id));

-- ---------------------------------------------------------------------------
-- memberships
-- ---------------------------------------------------------------------------

alter table public.memberships enable row level security;

create policy memberships_select_member on public.memberships
  for select to authenticated
  using (public.is_association_member(association_id) or user_id = auth.uid());

create policy memberships_insert_board on public.memberships
  for insert to authenticated
  with check (public.is_association_board_member(association_id));

create policy memberships_update_board on public.memberships
  for update to authenticated
  using (public.is_association_board_member(association_id))
  with check (public.is_association_board_member(association_id));

create policy memberships_delete_board on public.memberships
  for delete to authenticated
  using (public.is_association_board_member(association_id));
-- The never-zero-board-admins trigger (migration 01) still applies on top
-- of these policies: a board member cannot delete/demote the last one.

-- ---------------------------------------------------------------------------
-- units
-- ---------------------------------------------------------------------------

alter table public.units enable row level security;

create policy units_select_member on public.units
  for select to authenticated
  using (public.is_association_member(association_id));

create policy units_write_board on public.units
  for insert to authenticated
  with check (public.is_association_board_member(association_id));

create policy units_update_board on public.units
  for update to authenticated
  using (public.is_association_board_member(association_id))
  with check (public.is_association_board_member(association_id));

create policy units_delete_board on public.units
  for delete to authenticated
  using (public.is_association_board_member(association_id));

-- ---------------------------------------------------------------------------
-- owners — PII. Board/bookkeeper see the roster; an owner sees only their
-- own row (via portal_user_id). Everyone else in the association sees none.
-- ---------------------------------------------------------------------------

alter table public.owners enable row level security;

create policy owners_select_board_or_self on public.owners
  for select to authenticated
  using (
    public.is_association_bookkeeper(association_id)
    or portal_user_id = auth.uid()
  );

create policy owners_write_board on public.owners
  for insert to authenticated
  with check (public.is_association_board_member(association_id));

create policy owners_update_board on public.owners
  for update to authenticated
  using (public.is_association_board_member(association_id))
  with check (public.is_association_board_member(association_id));

create policy owners_delete_board on public.owners
  for delete to authenticated
  using (public.is_association_board_member(association_id));

-- ---------------------------------------------------------------------------
-- dues_schedules
-- ---------------------------------------------------------------------------

alter table public.dues_schedules enable row level security;

create policy dues_schedules_select_member on public.dues_schedules
  for select to authenticated
  using (public.is_association_member(association_id));

create policy dues_schedules_write_board on public.dues_schedules
  for insert to authenticated
  with check (public.is_association_board_member(association_id));

create policy dues_schedules_update_board on public.dues_schedules
  for update to authenticated
  using (public.is_association_board_member(association_id))
  with check (public.is_association_board_member(association_id));

-- ---------------------------------------------------------------------------
-- funds — no DELETE policy at all: funds are never deleted in the app.
-- ---------------------------------------------------------------------------

alter table public.funds enable row level security;

create policy funds_select_member on public.funds
  for select to authenticated
  using (public.is_association_member(association_id));

create policy funds_insert_board on public.funds
  for insert to authenticated
  with check (public.is_association_board_member(association_id));

create policy funds_update_board on public.funds
  for update to authenticated
  using (public.is_association_board_member(association_id))
  with check (public.is_association_board_member(association_id));

-- ---------------------------------------------------------------------------
-- charges — board/bookkeeper, or the unit's current owner.
-- ---------------------------------------------------------------------------

alter table public.charges enable row level security;

create policy charges_select_board_or_unit_owner on public.charges
  for select to authenticated
  using (
    public.is_association_bookkeeper(association_id)
    or public.is_unit_owner(unit_id)
  );

create policy charges_write_board on public.charges
  for insert to authenticated
  with check (public.is_association_board_member(association_id));

create policy charges_update_board on public.charges
  for update to authenticated
  using (public.is_association_board_member(association_id))
  with check (public.is_association_board_member(association_id));

-- ---------------------------------------------------------------------------
-- ledger_entries — SELECT for board/bookkeeper or the unit's owner;
-- INSERT for board members only; UPDATE/DELETE have no policy and the
-- grants were revoked in migration 03, plus the immutability trigger.
-- ---------------------------------------------------------------------------

alter table public.ledger_entries enable row level security;

create policy ledger_select_board_or_unit_owner on public.ledger_entries
  for select to authenticated
  using (
    public.is_association_bookkeeper(association_id)
    or (unit_id is not null and public.is_unit_owner(unit_id))
  );

create policy ledger_insert_board on public.ledger_entries
  for insert to authenticated
  with check (
    public.is_association_board_member(association_id)
    and (created_by_user_id is null or created_by_user_id = auth.uid())
  );

-- ---------------------------------------------------------------------------
-- import_batches / import_rows — board only, end to end.
-- ---------------------------------------------------------------------------

alter table public.import_batches enable row level security;

create policy import_batches_board_all on public.import_batches
  for select to authenticated
  using (public.is_association_board_member(association_id));

create policy import_batches_insert_board on public.import_batches
  for insert to authenticated
  with check (public.is_association_board_member(association_id));

create policy import_batches_update_board on public.import_batches
  for update to authenticated
  using (public.is_association_board_member(association_id))
  with check (public.is_association_board_member(association_id));

alter table public.import_rows enable row level security;

create policy import_rows_board_all on public.import_rows
  for select to authenticated
  using (
    exists (
      select 1 from public.import_batches b
      where b.id = import_rows.batch_id
        and public.is_association_board_member(b.association_id)
    )
  );

create policy import_rows_insert_board on public.import_rows
  for insert to authenticated
  with check (
    exists (
      select 1 from public.import_batches b
      where b.id = import_rows.batch_id
        and public.is_association_board_member(b.association_id)
    )
  );

-- ---------------------------------------------------------------------------
-- Grants for the API roles (RLS still gates every row).
-- ---------------------------------------------------------------------------

grant select, insert, update, delete on
  public.profiles, public.memberships, public.units, public.owners
  to authenticated;
grant select, update on public.associations to authenticated;
grant select, insert, update on
  public.dues_schedules, public.funds, public.charges,
  public.import_batches, public.import_rows
  to authenticated;
grant select, insert on public.ledger_entries to authenticated;
grant select on public.fund_balances, public.unit_balances to authenticated;
-- associations/memberships INSERT happens through security-definer RPCs
-- (migration 06) and the board policies above; no anon grants anywhere.
