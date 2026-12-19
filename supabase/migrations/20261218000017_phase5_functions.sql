-- DuesLedger — Migration 17: Phase 5 functions — the compliance
-- deadline engine, the resale-packet lifecycle, the standalone full
-- export, and the two owner-portal reads (association summary + board
-- directory).
--
-- Every write follows the Phase 2–4 pattern: a security-definer RPC
-- that checks the caller's role itself. The two portal reads are
-- definer functions too — an owner cannot read the raw ledger, so the
-- summary is computed inside the function and only the totals cross
-- the boundary.

-- ---------------------------------------------------------------------------
-- set_building_facts — the board attests the building facts the SIRS /
-- milestone gates read. Verification is a timestamp, not a boolean:
-- the calendar can show WHEN the board verified the story count, and
-- clearing verification (p_verified false) un-seeds the gated items
-- at the next sync.
-- ---------------------------------------------------------------------------

create or replace function public.set_building_facts(
  p_association_id uuid,
  p_stories int,
  p_verified boolean,
  p_milestone_due date default null
)
returns jsonb
language plpgsql
security definer
set search_path = public
as $$
begin
  perform public.assert_board_member(p_association_id);

  if p_stories is not null and p_stories < 0 then
    raise exception 'story count cannot be negative' using errcode = 'check_violation';
  end if;

  update public.associations
  set buildings_stories_max = p_stories,
      buildings_stories_verified_at =
        case when coalesce(p_verified, false) then now() else null end,
      milestone_inspection_due_date = p_milestone_due
  where id = p_association_id;

  perform public.log_audit(
    p_association_id, 'building_facts_set', 'association', p_association_id,
    jsonb_build_object(
      'buildings_stories_max', p_stories,
      'verified', coalesce(p_verified, false),
      'milestone_inspection_due_date', p_milestone_due
    )
  );

  return jsonb_build_object(
    'association_id', p_association_id,
    'buildings_stories_max', p_stories,
    'verified', coalesce(p_verified, false),
    'milestone_inspection_due_date', p_milestone_due
  );
end;
$$;

grant execute on function public.set_building_facts(uuid, int, boolean, date)
  to authenticated;

-- ---------------------------------------------------------------------------
-- sync_compliance_deadlines — the engine. Derives the association's
-- deadlines from its own verified facts, upserts them by source_ref
-- (so re-running changes nothing), drops gated rows whose gate has
-- closed, completes rows whose packet was delivered, and recomputes
-- the upcoming / due_soon / overdue status of everything still open.
--
-- What the FL pack derives, and from what:
--   * state_annual_report — FL corporations file by May 1; derived
--     only for FL-incorporated associations.
--   * budget_adoption — due by the first day of the fiscal year,
--     derived from the association's own fiscal_year_start_month.
--   * sirs_due — the latest SIRS study's next_due_date, ONLY when
--     the building is a verified 3+ story building.
--   * milestone_inspection — the board-entered due date, same gate.
--   * resale_packet_due — one per open resale packet, due on the
--     packet's statutory due date.
-- Everything else (annual meeting, insurance renewal, records
-- posting, custom items) is board-entered with its source — the
-- engine never invents a date for them.
-- ---------------------------------------------------------------------------

create or replace function public.sync_compliance_deadlines(
  p_association_id uuid
)
returns jsonb
language plpgsql
security definer
set search_path = public
as $$
declare
  v_assoc public.associations%rowtype;
  v_today date := current_date;
  v_gate boolean;
  v_may1 date;
  v_budget_due date;
  v_study record;
  v_packet record;
  v_open int;
begin
  perform public.assert_board_member(p_association_id);

  select * into v_assoc from public.associations where id = p_association_id;
  if not found then
    raise exception 'association not found' using errcode = 'no_data_found';
  end if;

  v_gate := coalesce(v_assoc.buildings_stories_max, 0) >= 3
            and v_assoc.buildings_stories_verified_at is not null;

  -- FL annual report (May 1), FL pack only.
  if v_assoc.state_of_incorporation = 'FL' then
    v_may1 := make_date(extract(year from v_today)::int, 5, 1);
    if v_may1 < v_today then
      v_may1 := make_date(extract(year from v_today)::int + 1, 5, 1);
    end if;
    insert into public.compliance_deadlines (
      association_id, deadline_type, due_date, source, source_ref,
      created_by_user_id
    ) values (
      p_association_id, 'state_annual_report', v_may1,
      'Florida Division of Corporations annual report — due May 1 each year',
      'fl_annual_report:' || extract(year from v_may1)::int,
      auth.uid()
    )
    on conflict (association_id, deadline_type, source_ref)
      where source_ref is not null
    do update set due_date = excluded.due_date, source = excluded.source
      where public.compliance_deadlines.status <> 'done';
  end if;

  -- Budget adoption: by the first day of the fiscal year.
  v_budget_due := make_date(
    extract(year from v_today)::int, v_assoc.fiscal_year_start_month, 1);
  if v_budget_due < v_today then
    v_budget_due := v_budget_due + interval '1 year';
  end if;
  insert into public.compliance_deadlines (
    association_id, deadline_type, due_date, source, source_ref,
    created_by_user_id
  ) values (
    p_association_id, 'budget_adoption', v_budget_due,
    'Derived from the association''s fiscal year start (month '
      || v_assoc.fiscal_year_start_month || ') — adopt the budget by the first day of the fiscal year',
    'budget_adoption:' || v_budget_due::text,
    auth.uid()
  )
  on conflict (association_id, deadline_type, source_ref)
    where source_ref is not null
  do update set due_date = excluded.due_date, source = excluded.source
    where public.compliance_deadlines.status <> 'done';

  -- The gated pair: SIRS + milestone. Gate closed → any derived rows
  -- from a previously open gate are removed (never left asserting a
  -- date the facts no longer support). Completed rows stay: they are
  -- history, not claims.
  if v_gate then
    select s.id, s.next_due_date into v_study
    from public.reserve_studies s
    where s.association_id = p_association_id
      and s.study_type = 'sirs'
      and s.next_due_date is not null
    order by s.study_date desc, s.created_at desc
    limit 1;

    if found then
      insert into public.compliance_deadlines (
        association_id, deadline_type, due_date, source, source_ref,
        created_by_user_id
      ) values (
        p_association_id, 'sirs_due', v_study.next_due_date,
        'SIRS next due date from the association''s reserve study — building verified at '
          || v_assoc.buildings_stories_max || ' stories',
        'sirs_study:' || v_study.id,
        auth.uid()
      )
      on conflict (association_id, deadline_type, source_ref)
        where source_ref is not null
      do update set due_date = excluded.due_date, source = excluded.source
        where public.compliance_deadlines.status <> 'done';
    end if;

    if v_assoc.milestone_inspection_due_date is not null then
      insert into public.compliance_deadlines (
        association_id, deadline_type, due_date, source, source_ref,
        created_by_user_id
      ) values (
        p_association_id, 'milestone_inspection',
        v_assoc.milestone_inspection_due_date,
        'Milestone inspection due date entered by the board — building verified at '
          || v_assoc.buildings_stories_max || ' stories',
        'milestone:association',
        auth.uid()
      )
      on conflict (association_id, deadline_type, source_ref)
        where source_ref is not null
      do update set due_date = excluded.due_date, source = excluded.source
        where public.compliance_deadlines.status <> 'done';
    end if;
  else
    delete from public.compliance_deadlines
    where association_id = p_association_id
      and deadline_type in ('sirs_due', 'milestone_inspection')
      and source_ref is not null
      and status <> 'done';
  end if;

  -- One deadline per open resale packet, on its statutory due date.
  for v_packet in
    select id, due_at, status, delivered_at
    from public.resale_packets
    where association_id = p_association_id
  loop
    if v_packet.status in ('requested', 'generated') then
      insert into public.compliance_deadlines (
        association_id, deadline_type, due_date, source, source_ref,
        created_by_user_id
      ) values (
        p_association_id, 'resale_packet_due', v_packet.due_at::date,
        'Resale packet requested — Florida gives the association 10 business days',
        'resale_packet:' || v_packet.id,
        auth.uid()
      )
      on conflict (association_id, deadline_type, source_ref)
        where source_ref is not null
      do update set due_date = excluded.due_date, source = excluded.source
        where public.compliance_deadlines.status <> 'done';
    elsif v_packet.status = 'delivered' then
      update public.compliance_deadlines
      set status = 'done',
          completed_at = coalesce(completed_at, v_packet.delivered_at, now())
      where association_id = p_association_id
        and source_ref = 'resale_packet:' || v_packet.id
        and status <> 'done';
    elsif v_packet.status = 'expired' then
      delete from public.compliance_deadlines
      where association_id = p_association_id
        and source_ref = 'resale_packet:' || v_packet.id
        and status <> 'done';
    end if;
  end loop;

  -- Status recompute for everything still open.
  update public.compliance_deadlines
  set status = case
    when due_date < v_today then 'overdue'::deadline_status
    when due_date <= v_today + 30 then 'due_soon'::deadline_status
    else 'upcoming'::deadline_status
  end
  where association_id = p_association_id
    and status <> 'done';

  select count(*) into v_open
  from public.compliance_deadlines
  where association_id = p_association_id and status <> 'done';

  return jsonb_build_object(
    'association_id', p_association_id,
    'sirs_gate_open', v_gate,
    'open_deadlines', v_open
  );
end;
$$;

grant execute on function public.sync_compliance_deadlines(uuid)
  to authenticated;

-- ---------------------------------------------------------------------------
-- Board-entered deadlines: the board supplies the date AND its source
-- (bylaws, policy, contract). A deadline without a source is refused.
-- ---------------------------------------------------------------------------

create or replace function public.create_compliance_deadline(
  p_association_id uuid,
  p_deadline_type deadline_type,
  p_due_date date,
  p_source text
)
returns jsonb
language plpgsql
security definer
set search_path = public
as $$
declare
  v_id uuid;
begin
  perform public.assert_board_member(p_association_id);

  if p_due_date is null then
    raise exception 'a deadline needs a due date' using errcode = 'check_violation';
  end if;
  if coalesce(trim(p_source), '') = '' then
    raise exception 'a deadline needs its source — where the date came from'
      using errcode = 'check_violation';
  end if;

  insert into public.compliance_deadlines (
    association_id, deadline_type, due_date, source, created_by_user_id
  ) values (
    p_association_id, p_deadline_type, p_due_date, trim(p_source), auth.uid()
  )
  returning id into v_id;

  perform public.log_audit(
    p_association_id, 'deadline_created', 'compliance_deadline', v_id,
    jsonb_build_object(
      'deadline_type', p_deadline_type, 'due_date', p_due_date,
      'source', trim(p_source))
  );

  return jsonb_build_object('deadline_id', v_id);
end;
$$;

grant execute on function
  public.create_compliance_deadline(uuid, deadline_type, date, text)
  to authenticated;

create or replace function public.complete_compliance_deadline(
  p_deadline_id uuid
)
returns jsonb
language plpgsql
security definer
set search_path = public
as $$
declare
  v_row public.compliance_deadlines%rowtype;
begin
  select * into v_row from public.compliance_deadlines where id = p_deadline_id;
  if not found then
    raise exception 'deadline not found' using errcode = 'no_data_found';
  end if;

  perform public.assert_board_member(v_row.association_id);

  update public.compliance_deadlines
  set status = 'done', completed_at = now(),
      completed_by_user_id = auth.uid()
  where id = p_deadline_id;

  perform public.log_audit(
    v_row.association_id, 'deadline_completed', 'compliance_deadline',
    p_deadline_id,
    jsonb_build_object('deadline_type', v_row.deadline_type,
                       'due_date', v_row.due_date)
  );

  return jsonb_build_object('deadline_id', p_deadline_id, 'status', 'done');
end;
$$;

grant execute on function public.complete_compliance_deadline(uuid)
  to authenticated;

create or replace function public.delete_compliance_deadline(
  p_deadline_id uuid
)
returns jsonb
language plpgsql
security definer
set search_path = public
as $$
declare
  v_row public.compliance_deadlines%rowtype;
begin
  select * into v_row from public.compliance_deadlines where id = p_deadline_id;
  if not found then
    raise exception 'deadline not found' using errcode = 'no_data_found';
  end if;

  perform public.assert_board_member(v_row.association_id);

  delete from public.compliance_deadlines where id = p_deadline_id;

  perform public.log_audit(
    v_row.association_id, 'deadline_deleted', 'compliance_deadline',
    p_deadline_id,
    jsonb_build_object('deadline_type', v_row.deadline_type,
                       'due_date', v_row.due_date)
  );

  return jsonb_build_object('deadline_id', p_deadline_id, 'deleted', true);
end;
$$;

grant execute on function public.delete_compliance_deadline(uuid)
  to authenticated;

-- ---------------------------------------------------------------------------
-- generate_deadline_reminders — the 90/30/7 nags. For every open
-- deadline, the applicable threshold is the smallest of (7, 30, 90)
-- that is >= the days remaining; a send row is written the first time
-- a deadline sits inside a threshold and never again for that
-- threshold (the unique pair is the idempotency key). The rows are
-- the send queue: the nightly job emails board members from them.
-- ---------------------------------------------------------------------------

create or replace function public.generate_deadline_reminders(
  p_association_id uuid
)
returns jsonb
language plpgsql
security definer
set search_path = public
as $$
declare
  v_today date := current_date;
  v_generated jsonb := '[]'::jsonb;
  v_row record;
  v_threshold int;
  v_send uuid;
begin
  perform public.assert_board_member(p_association_id);

  for v_row in
    select id, deadline_type, due_date, (due_date - v_today) as days_left
    from public.compliance_deadlines
    where association_id = p_association_id
      and status <> 'done'
      and due_date >= v_today
      and due_date <= v_today + 90
    order by due_date
  loop
    v_threshold := case
      when v_row.days_left <= 7 then 7
      when v_row.days_left <= 30 then 30
      else 90
    end;

    insert into public.deadline_reminder_sends (
      association_id, deadline_id, days_before
    ) values (
      p_association_id, v_row.id, v_threshold
    )
    on conflict (deadline_id, days_before) do nothing
    returning id into v_send;

    if v_send is not null then
      v_generated := v_generated || jsonb_build_object(
        'deadline_id', v_row.id,
        'deadline_type', v_row.deadline_type,
        'due_date', v_row.due_date,
        'days_before', v_threshold
      );
    end if;
  end loop;

  return jsonb_build_object(
    'association_id', p_association_id,
    'generated', v_generated,
    'generated_count', jsonb_array_length(v_generated)
  );
end;
$$;

grant execute on function public.generate_deadline_reminders(uuid)
  to authenticated;

-- ---------------------------------------------------------------------------
-- Resale packets. Intake → generation (frozen) → delivery.
-- ---------------------------------------------------------------------------

create or replace function public.request_resale_packet(
  p_association_id uuid,
  p_unit_id uuid,
  p_requested_by text,
  p_requested_by_contact text default null,
  p_requested_at timestamptz default null
)
returns jsonb
language plpgsql
security definer
set search_path = public
as $$
declare
  v_requested_at timestamptz := coalesce(p_requested_at, now());
  v_due date;
  v_id uuid;
begin
  perform public.assert_board_member(p_association_id);

  if coalesce(trim(p_requested_by), '') = '' then
    raise exception 'who requested the packet (seller, realtor, title company) is required'
      using errcode = 'check_violation';
  end if;

  if not exists (
    select 1 from public.units
    where id = p_unit_id and association_id = p_association_id
  ) then
    raise exception 'unit does not belong to this association'
      using errcode = 'check_violation';
  end if;

  -- FL: the association has 10 business days from the request.
  v_due := public.add_business_days(v_requested_at::date, 10);

  insert into public.resale_packets (
    association_id, unit_id, requested_by, requested_by_contact,
    requested_at, due_at, created_by_user_id
  ) values (
    p_association_id, p_unit_id, trim(p_requested_by),
    nullif(trim(p_requested_by_contact), ''),
    v_requested_at, v_due::timestamptz, auth.uid()
  )
  returning id into v_id;

  perform public.log_audit(
    p_association_id, 'resale_packet_requested', 'resale_packet', v_id,
    jsonb_build_object(
      'unit_id', p_unit_id, 'requested_by', trim(p_requested_by),
      'due_at', v_due)
  );

  return jsonb_build_object(
    'packet_id', v_id,
    'requested_at', v_requested_at,
    'due_at', v_due,
    'status', 'requested'
  );
end;
$$;

grant execute on function public.request_resale_packet(
  uuid, uuid, text, text, timestamptz) to authenticated;

-- Generation assembles the packet from the LIVE books at click time
-- and freezes it: balances, the unit's open charges, the dues the
-- buyer will owe, both fund balances, and anything pending. The
-- snapshot lands on the packet row and a board-only document row is
-- created in the vault so the packet lives with the records.
create or replace function public.generate_resale_packet(p_packet_id uuid)
returns jsonb
language plpgsql
security definer
set search_path = public
as $$
declare
  v_packet public.resale_packets%rowtype;
  v_assoc public.associations%rowtype;
  v_unit public.units%rowtype;
  v_owner public.owners%rowtype;
  v_balance numeric(12,2);
  v_snapshot jsonb;
  v_document uuid;
begin
  select * into v_packet from public.resale_packets where id = p_packet_id;
  if not found then
    raise exception 'resale packet not found' using errcode = 'no_data_found';
  end if;

  perform public.assert_board_member(v_packet.association_id);

  if v_packet.status <> 'requested' then
    raise exception 'only a requested packet can be generated (status is %)',
      v_packet.status using errcode = 'check_violation';
  end if;

  select * into v_assoc from public.associations
  where id = v_packet.association_id;
  select * into v_unit from public.units where id = v_packet.unit_id;
  select * into v_owner from public.owners
  where unit_id = v_packet.unit_id and ownership_end is null;

  select coalesce(sum(amount), 0) into v_balance
  from public.ledger_entries where unit_id = v_packet.unit_id;

  v_snapshot := jsonb_build_object(
    'packet', jsonb_build_object(
      'kind', 'resale_packet',
      'generated_at', now(),
      'requested_at', v_packet.requested_at,
      'due_at', v_packet.due_at,
      'requested_by', v_packet.requested_by,
      'turnaround', 'Florida: 10 business days from the request'
    ),
    'association', jsonb_build_object(
      'legal_name', v_assoc.legal_name,
      'display_name', v_assoc.display_name,
      'association_type', v_assoc.association_type,
      'address_line', v_assoc.address_line,
      'city', v_assoc.city, 'state', v_assoc.state, 'zip', v_assoc.zip,
      'unit_count', v_assoc.unit_count
    ),
    'unit', jsonb_build_object(
      'unit_label', v_unit.unit_label,
      'building', v_unit.building
    ),
    'owner', case when v_owner.id is null then null else jsonb_build_object(
      'display_name', v_owner.display_name,
      'mailing_address', v_owner.mailing_address,
      'ownership_start', v_owner.ownership_start
    ) end,
    'balance', jsonb_build_object(
      'amount_due', v_balance,
      'as_of', now()
    ),
    'open_charges', coalesce((
      select jsonb_agg(jsonb_build_object(
        'period', c.period, 'amount', c.amount,
        'operating_portion', c.operating_portion,
        'reserve_portion', c.reserve_portion,
        'due_date', c.due_date, 'status', c.status
      ) order by c.due_date)
      from public.charges c
      where c.unit_id = v_packet.unit_id and c.status <> 'paid'
    ), '[]'::jsonb),
    'dues', coalesce((
      select jsonb_agg(jsonb_build_object(
        'name', s.name, 'amount_per_unit', s.amount_per_unit,
        'cadence', s.cadence,
        'operating_portion', s.operating_portion,
        'reserve_portion', s.reserve_portion,
        'special_assessment', s.special_assessment,
        'effective_from', s.effective_from,
        'effective_to', s.effective_to,
        'late_fee_rule', s.late_fee_rule
      ) order by s.effective_from)
      from public.dues_schedules s
      where s.association_id = v_packet.association_id
        and s.effective_from <= current_date
        and (s.effective_to is null or s.effective_to >= current_date)
    ), '[]'::jsonb),
    'funds', coalesce((
      select jsonb_agg(jsonb_build_object(
        'name', f.name, 'fund_type', f.fund_type,
        'balance', coalesce((
          select sum(le.amount) from public.ledger_entries le
          where le.fund_id = f.id), 0)
      ) order by f.fund_type, f.name)
      from public.funds f
      where f.association_id = v_packet.association_id and f.is_system
    ), '[]'::jsonb),
    'pending_items', coalesce((
      select jsonb_agg(
        'Open charge: ' || c.period || ' — $' || c.amount::text
          || ' (' || c.status || '), due ' || c.due_date::text
        order by c.due_date)
      from public.charges c
      where c.unit_id = v_packet.unit_id and c.status <> 'paid'
    ), '[]'::jsonb)
  );

  insert into public.documents (
    association_id, category, title, visibility, uploaded_by_user_id
  ) values (
    v_packet.association_id, 'resale_packet',
    'Resale packet — ' || v_unit.unit_label || ' — '
      || to_char(now(), 'YYYY-MM-DD'),
    'board_only', auth.uid()
  )
  returning id into v_document;

  update public.resale_packets
  set snapshot = v_snapshot, document_id = v_document, status = 'generated'
  where id = p_packet_id;

  perform public.log_audit(
    v_packet.association_id, 'resale_packet_generated', 'resale_packet',
    p_packet_id,
    jsonb_build_object(
      'unit_id', v_packet.unit_id, 'amount_due', v_balance,
      'document_id', v_document)
  );

  return jsonb_build_object(
    'packet_id', p_packet_id, 'status', 'generated',
    'document_id', v_document, 'amount_due', v_balance
  );
end;
$$;

grant execute on function public.generate_resale_packet(uuid) to authenticated;

create or replace function public.deliver_resale_packet(
  p_packet_id uuid,
  p_delivered_to text
)
returns jsonb
language plpgsql
security definer
set search_path = public
as $$
declare
  v_packet public.resale_packets%rowtype;
begin
  select * into v_packet from public.resale_packets where id = p_packet_id;
  if not found then
    raise exception 'resale packet not found' using errcode = 'no_data_found';
  end if;

  perform public.assert_board_member(v_packet.association_id);

  if v_packet.status <> 'generated' then
    raise exception 'only a generated packet can be delivered (status is %)',
      v_packet.status using errcode = 'check_violation';
  end if;
  if coalesce(trim(p_delivered_to), '') = '' then
    raise exception 'who the packet was delivered to is required'
      using errcode = 'check_violation';
  end if;

  update public.resale_packets
  set status = 'delivered', delivered_to = trim(p_delivered_to),
      delivered_at = now()
  where id = p_packet_id;

  -- The packet's calendar deadline closes with the delivery.
  update public.compliance_deadlines
  set status = 'done', completed_at = now(),
      completed_by_user_id = auth.uid()
  where association_id = v_packet.association_id
    and source_ref = 'resale_packet:' || p_packet_id
    and status <> 'done';

  perform public.log_audit(
    v_packet.association_id, 'resale_packet_delivered', 'resale_packet',
    p_packet_id,
    jsonb_build_object('delivered_to', trim(p_delivered_to))
  );

  return jsonb_build_object(
    'packet_id', p_packet_id, 'status', 'delivered',
    'delivered_to', trim(p_delivered_to)
  );
end;
$$;

grant execute on function public.deliver_resale_packet(uuid, text)
  to authenticated;

create or replace function public.expire_resale_packet(p_packet_id uuid)
returns jsonb
language plpgsql
security definer
set search_path = public
as $$
declare
  v_packet public.resale_packets%rowtype;
begin
  select * into v_packet from public.resale_packets where id = p_packet_id;
  if not found then
    raise exception 'resale packet not found' using errcode = 'no_data_found';
  end if;

  perform public.assert_board_member(v_packet.association_id);

  if v_packet.status not in ('requested', 'generated') then
    raise exception 'only an open packet can expire (status is %)',
      v_packet.status using errcode = 'check_violation';
  end if;

  update public.resale_packets set status = 'expired' where id = p_packet_id;

  delete from public.compliance_deadlines
  where association_id = v_packet.association_id
    and source_ref = 'resale_packet:' || p_packet_id
    and status <> 'done';

  perform public.log_audit(
    v_packet.association_id, 'resale_packet_expired', 'resale_packet',
    p_packet_id, jsonb_build_object('was_status', v_packet.status)
  );

  return jsonb_build_object('packet_id', p_packet_id, 'status', 'expired');
end;
$$;

grant execute on function public.expire_resale_packet(uuid) to authenticated;

-- ---------------------------------------------------------------------------
-- generate_full_export — the standalone handover (checklist #6). One
-- call assembles every section from the live books and freezes it on
-- an exports row; the app turns the payload into the ZIP download.
-- close_association's handover keeps its own Phase 4 path
-- (generate_treasurer_packet) — untouched by this function.
-- ---------------------------------------------------------------------------

create or replace function public.generate_full_export(
  p_association_id uuid,
  p_scope export_scope default 'full'
)
returns jsonb
language plpgsql
security definer
set search_path = public
as $$
declare
  v_user uuid := auth.uid();
  v_payload jsonb;
  v_export uuid;
  v_expires timestamptz := now() + interval '7 days';
  v_counts jsonb;
begin
  perform public.assert_board_member(p_association_id);

  if p_scope = 'owner_ledger' then
    raise exception 'owner-ledger exports are served from the owner portal, not the full export'
      using errcode = 'check_violation';
  end if;

  v_payload := jsonb_build_object(
    'export', jsonb_build_object(
      'scope', p_scope,
      'generated_at', now(),
      'generated_by_user_id', v_user,
      'association_id', p_association_id
    ),
    'association', (
      select to_jsonb(a) - 'pilot_terms'
      from public.associations a where a.id = p_association_id
    ),
    'units', coalesce((
      select jsonb_agg(to_jsonb(u) order by u.unit_label)
      from public.units u where u.association_id = p_association_id
    ), '[]'::jsonb),
    'owners', coalesce((
      select jsonb_agg(to_jsonb(o) order by o.unit_label, o.ownership_start)
      from (
        select ow.*, u.unit_label
        from public.owners ow
        join public.units u on u.id = ow.unit_id
        where ow.association_id = p_association_id
      ) o
    ), '[]'::jsonb),
    'funds', coalesce((
      select jsonb_agg(jsonb_build_object(
        'id', f.id, 'name', f.name, 'fund_type', f.fund_type,
        'is_system', f.is_system,
        'balance', coalesce((
          select sum(le.amount) from public.ledger_entries le
          where le.fund_id = f.id), 0)
      ) order by f.fund_type, f.name)
      from public.funds f where f.association_id = p_association_id
    ), '[]'::jsonb),
    'dues_schedules', coalesce((
      select jsonb_agg(to_jsonb(s) order by s.effective_from)
      from public.dues_schedules s
      where s.association_id = p_association_id
    ), '[]'::jsonb),
    'charges', coalesce((
      select jsonb_agg(to_jsonb(c) order by c.due_date)
      from public.charges c where c.association_id = p_association_id
    ), '[]'::jsonb),
    'payments', coalesce((
      select jsonb_agg(to_jsonb(p) order by p.created_at)
      from public.payments p where p.association_id = p_association_id
    ), '[]'::jsonb),
    'ledger_entries', coalesce((
      select jsonb_agg(to_jsonb(le) order by le.created_at)
      from public.ledger_entries le
      where le.association_id = p_association_id
    ), '[]'::jsonb),
    'documents', coalesce((
      select jsonb_agg(to_jsonb(d) order by d.posted_at)
      from public.documents d where d.association_id = p_association_id
    ), '[]'::jsonb),
    'deadlines', coalesce((
      select jsonb_agg(to_jsonb(cd) order by cd.due_date)
      from public.compliance_deadlines cd
      where cd.association_id = p_association_id
    ), '[]'::jsonb),
    'board', coalesce((
      select jsonb_agg(jsonb_build_object(
        'name', pr.full_name, 'email', pr.email, 'role', m.role,
        'is_primary_contact', m.is_primary_contact
      ) order by m.role)
      from public.memberships m
      join public.profiles pr on pr.id = m.user_id
      where m.association_id = p_association_id
        and public.is_board_role(m.role)
    ), '[]'::jsonb),
    'reserve_status', (
      select jsonb_build_object(
        'reserve_balance', coalesce(sum(le.amount), 0)
      )
      from public.ledger_entries le
      join public.funds f on f.id = le.fund_id
      where le.association_id = p_association_id
        and f.fund_type = 'reserve'
    )
  );

  v_counts := jsonb_build_object(
    'units', jsonb_array_length(v_payload -> 'units'),
    'owners', jsonb_array_length(v_payload -> 'owners'),
    'ledger_entries', jsonb_array_length(v_payload -> 'ledger_entries'),
    'documents', jsonb_array_length(v_payload -> 'documents'),
    'deadlines', jsonb_array_length(v_payload -> 'deadlines')
  );

  insert into public.exports (
    association_id, requested_by_user_id, scope, payload, download_expires_at
  ) values (
    p_association_id, v_user, p_scope, v_payload, v_expires
  )
  returning id into v_export;

  perform public.log_audit(
    p_association_id, 'export_generated', 'export', v_export,
    jsonb_build_object('scope', p_scope, 'counts', v_counts)
  );

  return jsonb_build_object(
    'export_id', v_export, 'scope', p_scope,
    'generated_at', now(), 'download_expires_at', v_expires,
    'counts', v_counts
  );
end;
$$;

grant execute on function public.generate_full_export(uuid, export_scope)
  to authenticated;

-- ---------------------------------------------------------------------------
-- Owner-portal reads. Both are member-gated definer functions: the
-- caller must belong to the association, and only summary numbers
-- (never another unit's rows) cross back.
-- ---------------------------------------------------------------------------

create or replace function public.get_owner_association_summary(
  p_association_id uuid
)
returns jsonb
language plpgsql
security definer
set search_path = public
as $$
declare
  v_assoc public.associations%rowtype;
  v_operating numeric(12,2);
  v_reserve numeric(12,2);
  v_study record;
  v_required numeric(12,2);
  v_units int;
  v_schedules jsonb;
  v_annual_total numeric(12,2);
begin
  if auth.uid() is null then
    raise exception 'not authenticated' using errcode = 'insufficient_privilege';
  end if;
  if not public.is_association_member(p_association_id) then
    raise exception 'only a member of this association can see its summary'
      using errcode = 'insufficient_privilege';
  end if;

  select * into v_assoc from public.associations where id = p_association_id;

  select
    coalesce(sum(le.amount) filter (where f.fund_type = 'operating'), 0),
    coalesce(sum(le.amount) filter (where f.fund_type = 'reserve'), 0)
  into v_operating, v_reserve
  from public.ledger_entries le
  join public.funds f on f.id = le.fund_id
  where le.association_id = p_association_id;

  -- Latest study + its components' required total (the Phase 3 math,
  -- recomputed from the ledger so the caller's RLS slice cannot skew
  -- it).
  select s.id, s.study_type, s.study_date, s.next_due_date
  into v_study
  from public.reserve_studies s
  where s.association_id = p_association_id
  order by s.study_date desc, s.created_at desc
  limit 1;

  if v_study.id is not null then
    select coalesce(sum(required_balance), 0) into v_required
    from public.reserve_components where study_id = v_study.id;
  end if;

  select count(*) into v_units
  from public.units where association_id = p_association_id;

  select
    coalesce(jsonb_agg(jsonb_build_object(
      'name', s.name,
      'amount_per_unit', s.amount_per_unit,
      'cadence', s.cadence,
      'operating_portion', s.operating_portion,
      'reserve_portion', s.reserve_portion,
      'special_assessment', s.special_assessment,
      'annual_per_unit',
        s.amount_per_unit * case s.cadence when 'monthly' then 12 else 4 end
    ) order by s.effective_from), '[]'::jsonb),
    coalesce(sum(
      s.amount_per_unit * case s.cadence when 'monthly' then 12 else 4 end
    ), 0)
  into v_schedules, v_annual_total
  from public.dues_schedules s
  where s.association_id = p_association_id
    and s.effective_from <= current_date
    and (s.effective_to is null or s.effective_to >= current_date);

  return jsonb_build_object(
    'association', jsonb_build_object(
      'display_name', v_assoc.display_name,
      'unit_count', v_units
    ),
    'funds', jsonb_build_object(
      'operating_balance', v_operating,
      'reserve_balance', v_reserve
    ),
    'reserve', case when v_study.id is null then null else jsonb_build_object(
      'study_type', v_study.study_type,
      'study_date', v_study.study_date,
      'next_due_date', v_study.next_due_date,
      'required_total', v_required,
      'reserve_balance', v_reserve,
      'percent_funded', case
        when v_required is null or v_required = 0 then null
        else round(v_reserve * 100 / v_required, 2)
      end,
      'shortfall', case
        when v_required is null then null
        else greatest(v_required - v_reserve, 0)
      end
    ) end,
    'budget', jsonb_build_object(
      'schedules', v_schedules,
      'unit_count', v_units,
      'annual_dues_total', v_annual_total * v_units
    )
  );
end;
$$;

grant execute on function public.get_owner_association_summary(uuid)
  to authenticated;

-- The board directory owners see: names and roles only. Board email
-- addresses are PII and stay out of the owner-facing directory — an
-- owner reaches the board through the association, not by scraping
-- the portal.
create or replace function public.get_board_directory(p_association_id uuid)
returns jsonb
language plpgsql
security definer
set search_path = public
as $$
begin
  if auth.uid() is null then
    raise exception 'not authenticated' using errcode = 'insufficient_privilege';
  end if;
  if not public.is_association_member(p_association_id) then
    raise exception 'only a member of this association can see its board'
      using errcode = 'insufficient_privilege';
  end if;

  return coalesce((
    select jsonb_agg(jsonb_build_object(
      'name', pr.full_name,
      'role', m.role,
      'is_primary_contact', m.is_primary_contact
    ) order by
      case m.role
        when 'president' then 0
        when 'treasurer' then 1
        when 'secretary' then 2
        when 'board_member' then 3
        else 4
      end,
      pr.full_name)
    from public.memberships m
    join public.profiles pr on pr.id = m.user_id
    where m.association_id = p_association_id
      and public.is_board_role(m.role)
  ), '[]'::jsonb);
end;
$$;

grant execute on function public.get_board_directory(uuid) to authenticated;
