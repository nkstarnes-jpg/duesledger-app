-- DuesLedger — Migration 15: RLS for the Phase 4 tables, and the
-- close-association operation (BUILD_ORDER Phase 4 addition, ruled
-- during the Dec 18 live smoke test).
--
-- ---------------------------------------------------------------------------
-- RLS — same rule zero as migrations 05/09/12. Votes are readable by
-- every member of the association (a question is not a secret); ballots
-- are the association's record — bookkeepers see them, an owner sees
-- only their own unit's, and nobody writes one except cast_ballot.
-- Expenses are bookkeeper-read, RPC-written. 
-- ---------------------------------------------------------------------------

alter table public.votes enable row level security;
alter table public.ballots enable row level security;
alter table public.expenses enable row level security;

create policy votes_select_member on public.votes
  for select to authenticated
  using (public.is_association_member(association_id));

create policy votes_insert_board on public.votes
  for insert to authenticated
  with check (
    public.is_association_board_member(association_id)
    and (created_by_user_id is null or created_by_user_id = auth.uid())
  );

create policy votes_update_board on public.votes
  for update to authenticated
  using (public.is_association_board_member(association_id))
  with check (public.is_association_board_member(association_id));

create policy votes_delete_board on public.votes
  for delete to authenticated
  using (
    public.is_association_board_member(association_id)
    and status = 'draft'
  );

create policy ballots_select_bookkeeper_or_own on public.ballots
  for select to authenticated
  using (
    public.is_association_bookkeeper(association_id)
    or public.is_unit_owner(unit_id)
  );

create policy expenses_select_bookkeeper on public.expenses
  for select to authenticated
  using (public.is_association_bookkeeper(association_id));

revoke all on public.votes, public.ballots, public.expenses
  from anon, authenticated;
grant select, insert, update, delete on public.votes to authenticated;
grant select on public.ballots, public.expenses to authenticated;
grant all on public.votes, public.ballots, public.expenses to service_role;

-- ---------------------------------------------------------------------------
-- CLOSE ASSOCIATION
--
-- Why this needs machinery: three safeguards, each doing its job,
-- refuse a raw `delete from associations` —
--   * memberships_not_last_board_admin (an association must keep a
--     board member — until the association itself is being closed);
--   * funds_protect_system (system funds cannot be deleted — except
--     as part of deleting their whole association);
--   * block_ledger_mutation / block_audit_mutation (the books are
--     immutable — and stay immutable: closing deletes the association
--     wholesale, it never edits a single entry).
-- The Dec 18 smoke-test cleanup proved the point by hand (a one-off
-- maintenance transaction). This migration turns that into a
-- supported, guarded, application-level operation:
--
--   * The four trigger functions learn ONE narrow exception: a row
--     DELETE is allowed when the transaction carries the flag
--     duesledger.closing_association = <that row's association id>.
--     Updates are never excused — not even mid-close.
--   * The flag is transaction-local and is set only inside
--     close_association, a security-definer RPC that first verifies
--     the caller is a board member, demands the association's exact
--     legal name typed back as confirmation, generates the final
--     handover export from the live books, and leaves a tombstone
--     row (association_closures) recording what was closed, by whom,
--     and the final balances. No client can set the flag usefully:
--     it only excuses deletes of the one association named, inside a
--     transaction the RPC controls end to end.
-- ---------------------------------------------------------------------------

create table public.association_closures (
  id uuid primary key default gen_random_uuid(),
  association_id uuid not null, -- deliberately NO foreign key: it must survive the deletion
  legal_name text not null,
  display_name text not null,
  closed_by_user_id uuid references public.profiles (id) on delete set null,
  unit_count int not null default 0,
  operating_balance numeric(12,2) not null default 0,
  reserve_balance numeric(12,2) not null default 0,
  closed_at timestamptz not null default now()
);

alter table public.association_closures enable row level security;

create policy association_closures_select_own on public.association_closures
  for select to authenticated
  using (closed_by_user_id = auth.uid());

revoke all on public.association_closures from anon, authenticated;
grant select on public.association_closures to authenticated;
grant all on public.association_closures to service_role;

-- The narrow exception, shared by the four guard triggers below.
-- Execute is left open deliberately: the helper only reports whether
-- the CALLER's own transaction carries the flag for an association.
-- Learning that is harmless — the flag excuses a delete only inside
-- the transaction that set it, the API gives callers no way to set a
-- config value and delete in one transaction, and the only code that
-- sets it is close_association below, after its guards have passed.
create or replace function public.is_association_closing(assoc uuid)
returns boolean
language sql
stable
as $$
  select coalesce(
    current_setting('duesledger.closing_association', true), ''
  ) = assoc::text;
$$;

-- Ledger: deletes excused only for the association being closed by the
-- RPC, in that transaction. Updates remain impossible for everyone.
create or replace function public.block_ledger_mutation()
returns trigger
language plpgsql
as $$
begin
  if tg_op = 'DELETE' and public.is_association_closing(old.association_id) then
    return old;
  end if;
  raise exception 'ledger_entries are immutable: corrections are reversal entries'
    using errcode = 'check_violation';
end;
$$;

-- Audit log: same narrow exception.
create or replace function public.block_audit_mutation()
returns trigger
language plpgsql
as $$
begin
  if tg_op = 'DELETE' and public.is_association_closing(old.association_id) then
    return old;
  end if;
  raise exception 'audit_log is append-only'
    using errcode = 'check_violation';
end;
$$;

-- Never-last-board-admin: the invariant guards a LIVING association.
-- When the association itself is being deleted by the close RPC, its
-- memberships go with it.
create or replace function public.enforce_not_last_board_admin()
returns trigger
language plpgsql
as $$
declare
  remaining int;
begin
  if tg_op = 'DELETE' and public.is_association_closing(old.association_id) then
    return old;
  end if;

  if tg_op = 'UPDATE' and not public.is_board_role(old.role) then
    return new; -- row was not a board member; nothing to protect
  end if;
  if tg_op = 'UPDATE' and public.is_board_role(new.role) then
    return new; -- still a board member after the change
  end if;

  select count(*) into remaining
  from public.memberships m
  where m.association_id = old.association_id
    and m.id <> old.id
    and public.is_board_role(m.role);

  if remaining = 0 then
    raise exception 'association % must keep at least one board member', old.association_id
      using errcode = 'check_violation';
  end if;

  if tg_op = 'DELETE' then
    return old;
  end if;
  return new;
end;
$$;

-- System funds: protected from deletion — except as part of closing
-- their whole association through the RPC.
create or replace function public.protect_system_funds()
returns trigger
language plpgsql
as $$
begin
  if tg_op = 'DELETE' and public.is_association_closing(old.association_id) then
    return old;
  end if;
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

-- ---------------------------------------------------------------------------
-- close_association — the supported way to end an association.
--
-- Guards, in order:
--   1. The caller is a board member of THIS association.
--   2. p_confirmation_name is the association's exact legal name —
--      the type-it-to-confirm step, enforced server-side.
--   3. The final handover export is generated FIRST, from the live
--      books, inside the same transaction; its snapshot is returned
--      to the caller (the app offers it as the download) — if the
--      export cannot be generated, nothing is deleted.
-- Then the tombstone is written, the closing flag is set for this
-- transaction only, and the association row is deleted; every child
-- table cascades. Storage files are NOT touched by SQL — the app
-- removes the association's vault objects before calling this RPC
-- (see the close page's server action), and says so in its report if
-- that cleanup cannot run.
-- ---------------------------------------------------------------------------

create or replace function public.close_association(
  p_association_id uuid,
  p_confirmation_name text
)
returns jsonb
language plpgsql
security definer
set search_path = public
as $$
declare
  v_user uuid := auth.uid();
  v_assoc public.associations%rowtype;
  v_packet jsonb;
  v_snapshot jsonb;
  v_operating numeric(12,2);
  v_reserve numeric(12,2);
  v_units int;
begin
  if v_user is null then
    raise exception 'not authenticated' using errcode = 'insufficient_privilege';
  end if;

  perform public.assert_board_member(p_association_id);

  select * into v_assoc from public.associations where id = p_association_id;
  if not found then
    raise exception 'association not found' using errcode = 'no_data_found';
  end if;

  if coalesce(trim(p_confirmation_name), '') <> v_assoc.legal_name then
    raise exception 'confirmation does not match the association''s legal name — closing refused'
      using errcode = 'check_violation';
  end if;

  -- The export comes first. generate_treasurer_packet re-checks board
  -- membership itself and freezes the snapshot from the live books.
  v_packet := public.generate_treasurer_packet(p_association_id, 'handover_packet');
  select snapshot into v_snapshot
  from public.treasurer_packets where id = (v_packet ->> 'packet_id')::uuid;

  select
    coalesce(sum(amount) filter (where f.fund_type = 'operating'), 0),
    coalesce(sum(amount) filter (where f.fund_type = 'reserve'), 0)
  into v_operating, v_reserve
  from public.ledger_entries le
  join public.funds f on f.id = le.fund_id
  where le.association_id = p_association_id;

  select count(*) into v_units
  from public.units where association_id = p_association_id;

  insert into public.association_closures (
    association_id, legal_name, display_name, closed_by_user_id,
    unit_count, operating_balance, reserve_balance
  ) values (
    p_association_id, v_assoc.legal_name, v_assoc.display_name, v_user,
    v_units, v_operating, v_reserve
  );

  -- The one place this flag is ever set: transaction-local, naming
  -- exactly this association, seconds before the deletes below.
  perform set_config(
    'duesledger.closing_association', p_association_id::text, true);

  -- The RESTRICT-linked rows go first, in dependency order, so the
  -- final cascade never has to guess: expenses point at ledger entries
  -- and funds; ballots point at units; fund transfers point at funds;
  -- ledger entries point at funds and units. (The ledger and audit
  -- deletes are the two the flag exists to excuse — wholesale, for
  -- this association, in this transaction only.)
  delete from public.expenses where association_id = p_association_id;
  delete from public.ballots where association_id = p_association_id;
  delete from public.fund_transfers where association_id = p_association_id;
  delete from public.ledger_entries where association_id = p_association_id;
  delete from public.audit_log where association_id = p_association_id;

  -- Everything else (units, owners, funds, memberships, charges,
  -- payments, documents, votes, packets, bank rows, imports…) is a
  -- plain cascade off the association row.
  delete from public.associations where id = p_association_id;

  return jsonb_build_object(
    'closed', true,
    'association_id', p_association_id,
    'legal_name', v_assoc.legal_name,
    'unit_count', v_units,
    'operating_balance', v_operating,
    'reserve_balance', v_reserve,
    'export', v_snapshot
  );
end;
$$;

grant execute on function public.close_association(uuid, text) to authenticated;
