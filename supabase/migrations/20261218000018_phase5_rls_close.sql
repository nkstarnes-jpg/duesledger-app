-- DuesLedger — Migration 18: RLS for the Phase 5 tables, and the one
-- addition close_association needs for them.
--
-- ---------------------------------------------------------------------------
-- RLS — rule zero as migrations 05/09/12/15. The calendar and the
-- packet queue are the books' business: bookkeeper reads, RPC writes.
-- Projects and announcements are the association's living room:
-- every member reads them; only the board writes. Exports are frozen
-- snapshots of everything — bookkeeper reads, generated only by the
-- board-gated RPC.
-- ---------------------------------------------------------------------------

alter table public.compliance_deadlines enable row level security;
alter table public.deadline_reminder_sends enable row level security;
alter table public.resale_packets enable row level security;
alter table public.exports enable row level security;
alter table public.projects enable row level security;
alter table public.announcements enable row level security;

create policy compliance_deadlines_select_bookkeeper
  on public.compliance_deadlines
  for select to authenticated
  using (public.is_association_bookkeeper(association_id));

create policy compliance_deadlines_insert_board
  on public.compliance_deadlines
  for insert to authenticated
  with check (
    public.is_association_board_member(association_id)
    and (created_by_user_id is null or created_by_user_id = auth.uid())
  );

create policy compliance_deadlines_update_board
  on public.compliance_deadlines
  for update to authenticated
  using (public.is_association_board_member(association_id))
  with check (public.is_association_board_member(association_id));

create policy compliance_deadlines_delete_board
  on public.compliance_deadlines
  for delete to authenticated
  using (public.is_association_board_member(association_id));

create policy deadline_reminder_sends_select_bookkeeper
  on public.deadline_reminder_sends
  for select to authenticated
  using (public.is_association_bookkeeper(association_id));

create policy resale_packets_select_bookkeeper on public.resale_packets
  for select to authenticated
  using (public.is_association_bookkeeper(association_id));

create policy exports_select_bookkeeper on public.exports
  for select to authenticated
  using (public.is_association_bookkeeper(association_id));

create policy projects_select_member on public.projects
  for select to authenticated
  using (public.is_association_member(association_id));

create policy projects_insert_board on public.projects
  for insert to authenticated
  with check (
    public.is_association_board_member(association_id)
    and (created_by_user_id is null or created_by_user_id = auth.uid())
  );

create policy projects_update_board on public.projects
  for update to authenticated
  using (public.is_association_board_member(association_id))
  with check (public.is_association_board_member(association_id));

create policy projects_delete_board on public.projects
  for delete to authenticated
  using (public.is_association_board_member(association_id));

create policy announcements_select_member on public.announcements
  for select to authenticated
  using (public.is_association_member(association_id));

create policy announcements_insert_board on public.announcements
  for insert to authenticated
  with check (
    public.is_association_board_member(association_id)
    and (created_by_user_id is null or created_by_user_id = auth.uid())
  );

create policy announcements_update_board on public.announcements
  for update to authenticated
  using (public.is_association_board_member(association_id))
  with check (public.is_association_board_member(association_id));

create policy announcements_delete_board on public.announcements
  for delete to authenticated
  using (public.is_association_board_member(association_id));

revoke all on public.compliance_deadlines, public.deadline_reminder_sends,
  public.resale_packets, public.exports, public.projects,
  public.announcements
  from anon, authenticated;
grant select, insert, update, delete
  on public.compliance_deadlines, public.projects, public.announcements
  to authenticated;
grant select on public.deadline_reminder_sends, public.resale_packets,
  public.exports to authenticated;
grant all on public.compliance_deadlines, public.deadline_reminder_sends,
  public.resale_packets, public.exports, public.projects,
  public.announcements to service_role;

-- ---------------------------------------------------------------------------
-- CLOSE ASSOCIATION — Phase 5 addition. close_association is
-- recreated with exactly one change from migration 15: resale_packets
-- joins the ordered pre-deletes, because its unit_id is a RESTRICT
-- reference (a packet is evidence about a unit; it may not vanish
-- silently under a unit delete) and the association cascade would
-- otherwise meet it mid-flight. Every other Phase 5 table cascades
-- plainly off the association row (deadlines, reminder sends,
-- exports, projects, announcements), so nothing else changes: the
-- guards, the flag, the tombstone, and the export-first order are
-- byte-for-byte the Phase 4 operation.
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
  -- final cascade never has to guess: resale packets and expenses
  -- point at ledger entries, documents, and units; ballots point at
  -- units; fund transfers point at funds; ledger entries point at
  -- funds and units. (The ledger and audit deletes are the two the
  -- flag exists to excuse — wholesale, for this association, in this
  -- transaction only.)
  delete from public.resale_packets where association_id = p_association_id;
  delete from public.expenses where association_id = p_association_id;
  delete from public.ballots where association_id = p_association_id;
  delete from public.fund_transfers where association_id = p_association_id;
  delete from public.ledger_entries where association_id = p_association_id;
  delete from public.audit_log where association_id = p_association_id;

  -- Everything else (units, owners, funds, memberships, charges,
  -- payments, documents, votes, packets, bank rows, imports, and the
  -- Phase 5 tables…) is a plain cascade off the association row.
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
