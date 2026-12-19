-- DuesLedger — Migration 08: the Phase 2 money path (DATA_MODEL §§5–7,
-- BUILD_ORDER Phase 2).
--
-- Everything that moves money on the books lives here, in the database,
-- so the rules hold no matter which client calls them:
--
-- * generate_charges       — one charge per unit per period, split into
--                            operating/reserve portions, each portion
--                            posted to the ledger exactly once.
-- * apply_payment_transition — THE payment state machine. The Stripe
--                            webhook (service_role only) drives it.
--                            Posting happens only on the transition INTO
--                            'succeeded'; a return/refund reverses the
--                            original entries. Replays are no-ops.
-- * post_payment_to_ledger — allocates a succeeded payment across the
--                            unit's open charges (oldest first, or the
--                            one named charge) and writes ONE entry per
--                            fund. Aggregating per fund is what makes
--                            the (payment, fund) unique index in
--                            migration 07 a complete idempotency proof.
-- * apply_late_fees        — posts the schedule's late-fee rule once per
--                            charge. Math and reminders only: NO lien or
--                            legal-letter automation exists anywhere in
--                            this codebase, by design (README bright line).
-- * record_manual_payment  — check/cash recorded by the board, posted
--                            through the same path as Stripe payments.
-- * create_owner_payment   — the owner pay flow's record; validates the
--                            caller owns the unit (or is board), that
--                            cards are enabled before a card payment,
--                            and that an ACH fee never exceeds Stripe's
--                            $5 cap. Stamps fee_disclosed_at: the pay
--                            screen renders the disclosure BEFORE this
--                            is called (see the pay page).
-- * run_reconciliation     — compares the payments mirror against the
--                            ledger and stores the verdict.
-- * unit_ageing (view)     — delinquency buckets per unit.

-- ---------------------------------------------------------------------------
-- Internal helpers (not API-callable; execute revoked below)
-- ---------------------------------------------------------------------------

create or replace function public.assert_board_member(p_association_id uuid)
returns void
language plpgsql
as $$
begin
  if auth.uid() is null then
    raise exception 'not authenticated' using errcode = 'insufficient_privilege';
  end if;
  if not exists (
    select 1 from public.memberships m
    where m.association_id = p_association_id
      and m.user_id = auth.uid()
      and public.is_board_role(m.role)
  ) then
    raise exception 'only a board member can do this'
      using errcode = 'insufficient_privilege';
  end if;
end;
$$;

create or replace function public.assert_bookkeeper(p_association_id uuid)
returns void
language plpgsql
as $$
begin
  if auth.uid() is null then
    raise exception 'not authenticated' using errcode = 'insufficient_privilege';
  end if;
  if not exists (
    select 1 from public.memberships m
    where m.association_id = p_association_id
      and m.user_id = auth.uid()
      and (public.is_board_role(m.role) or m.role = 'bookkeeper_view')
  ) then
    raise exception 'only a board member or bookkeeper can do this'
      using errcode = 'insufficient_privilege';
  end if;
end;
$$;

-- A charge's status is a pure function of its succeeded allocations.
create or replace function public.refresh_charge_status(p_charge_id uuid)
returns void
language plpgsql
security definer
set search_path = public
as $$
declare
  v_charge public.charges%rowtype;
  v_paid numeric(12,2);
begin
  select * into v_charge from public.charges where id = p_charge_id;
  if not found or v_charge.status = 'written_off' then
    return;
  end if;

  select coalesce(sum(pa.amount), 0) into v_paid
  from public.payment_allocations pa
  join public.payments p on p.id = pa.payment_id
  where pa.charge_id = p_charge_id and p.status = 'succeeded';

  update public.charges
  set status = case
    when v_paid >= v_charge.amount then 'paid'::charge_status
    when v_paid > 0 then 'partially_paid'::charge_status
    else 'open'::charge_status
  end
  where id = p_charge_id;
end;
$$;

-- ---------------------------------------------------------------------------
-- post_payment_to_ledger — internal. Allocates the payment's dues portion
-- (amount - processing_fee) across open charges and writes one ledger
-- entry per fund. Guarded three ways: posted_at, the caller's state
-- machine, and the (source_id, fund_id) unique index from migration 07.
-- ---------------------------------------------------------------------------

create or replace function public.post_payment_to_ledger(p_payment_id uuid)
returns jsonb
language plpgsql
security definer
set search_path = public
as $$
declare
  v_payment public.payments%rowtype;
  v_remaining numeric(12,2);
  v_op_fund uuid;
  v_res_fund uuid;
  v_charge record;
  v_outstanding numeric(12,2);
  v_alloc numeric(12,2);
  v_op_share numeric(12,2);
  v_res_share numeric(12,2);
  v_op_total numeric(12,2) := 0;
  v_res_total numeric(12,2) := 0;
  v_entries int := 0;
  v_unapplied numeric(12,2) := 0;
  v_charge_ids uuid[] := '{}';
  i int;
begin
  select * into v_payment
  from public.payments where id = p_payment_id
  for update;

  if not found then
    raise exception 'payment not found' using errcode = 'no_data_found';
  end if;

  if v_payment.posted_at is not null then
    return jsonb_build_object('posted', false, 'reason', 'already_posted');
  end if;

  v_remaining := v_payment.amount - v_payment.processing_fee;

  select id into v_op_fund from public.funds
  where association_id = v_payment.association_id and is_system
    and fund_type = 'operating' and parent_fund_id is null;
  select id into v_res_fund from public.funds
  where association_id = v_payment.association_id and is_system
    and fund_type = 'reserve' and parent_fund_id is null;
  if v_op_fund is null or v_res_fund is null then
    raise exception 'association is missing its system funds'
      using errcode = 'check_violation';
  end if;

  if v_payment.charge_id is not null and not exists (
    select 1 from public.charges c
    where c.id = v_payment.charge_id
      and c.unit_id = v_payment.unit_id
      and c.association_id = v_payment.association_id
  ) then
    raise exception 'payment charge does not belong to the payment unit'
      using errcode = 'check_violation';
  end if;

  for v_charge in
    select c.*
    from public.charges c
    where c.association_id = v_payment.association_id
      and c.unit_id = v_payment.unit_id
      and c.status <> 'written_off'
      and (v_payment.charge_id is null or c.id = v_payment.charge_id)
    order by c.due_date asc, c.created_at asc
  loop
    exit when v_remaining <= 0;

    select v_charge.amount - coalesce(sum(pa.amount), 0) into v_outstanding
    from public.payment_allocations pa
    join public.payments p on p.id = pa.payment_id
    where pa.charge_id = v_charge.id and p.status = 'succeeded';

    if v_outstanding <= 0 then
      continue;
    end if;

    v_alloc := least(v_remaining, v_outstanding);

    insert into public.payment_allocations
      (association_id, payment_id, charge_id, unit_id, amount)
    values
      (v_payment.association_id, p_payment_id, v_charge.id,
       v_payment.unit_id, v_alloc);

    if v_charge.amount > 0 then
      v_op_share := round(
        v_alloc * v_charge.operating_portion / v_charge.amount, 2);
    else
      v_op_share := v_alloc;
    end if;
    v_res_share := v_alloc - v_op_share;

    v_op_total := v_op_total + v_op_share;
    v_res_total := v_res_total + v_res_share;
    v_remaining := v_remaining - v_alloc;
    v_charge_ids := v_charge_ids || v_charge.id;
  end loop;

  -- Money paid beyond every open charge is an unapplied credit; it sits
  -- in the operating fund against the unit, visible in the balance.
  if v_remaining > 0 then
    v_op_total := v_op_total + v_remaining;
    v_unapplied := v_remaining;
  end if;

  if v_op_total > 0 then
    insert into public.ledger_entries (
      association_id, fund_id, unit_id, entry_type, amount, memo,
      source_type, source_id
    ) values (
      v_payment.association_id, v_op_fund, v_payment.unit_id, 'payment',
      -v_op_total, 'Payment received — operating portion',
      'payment', p_payment_id
    );
    v_entries := v_entries + 1;
  end if;

  if v_res_total > 0 then
    insert into public.ledger_entries (
      association_id, fund_id, unit_id, entry_type, amount, memo,
      source_type, source_id
    ) values (
      v_payment.association_id, v_res_fund, v_payment.unit_id, 'payment',
      -v_res_total, 'Payment received — reserve portion',
      'payment', p_payment_id
    );
    v_entries := v_entries + 1;
  end if;

  for i in 1 .. coalesce(array_length(v_charge_ids, 1), 0) loop
    perform public.refresh_charge_status(v_charge_ids[i]);
  end loop;

  update public.payments set posted_at = now() where id = p_payment_id;

  return jsonb_build_object(
    'posted', true,
    'entries', v_entries,
    'operating', v_op_total,
    'reserve', v_res_total,
    'unapplied', v_unapplied
  );
end;
$$;

-- ---------------------------------------------------------------------------
-- apply_payment_transition — the state machine. service_role only: the
-- webhook route (and the fixture simulator, which is server-side too)
-- drives it. Transitions:
--   pending    -> processing | succeeded | failed | canceled
--   processing -> succeeded | failed | canceled
--   succeeded  -> returned | refunded   (posting is reversed)
--   everything else is terminal.
-- Re-applying the current status is a successful no-op, which is what
-- makes duplicate webhook deliveries harmless even when they arrive as
-- distinct Stripe events for the same transition.
-- ---------------------------------------------------------------------------

create or replace function public.apply_payment_transition(
  p_payment_id uuid,
  p_new_status payment_status,
  p_failure_code text default null,
  p_failure_reason text default null,
  p_stripe_event_id text default null
)
returns jsonb
language plpgsql
security definer
set search_path = public
as $$
declare
  v_payment public.payments%rowtype;
  v_old payment_status;
  v_allowed boolean;
  v_post jsonb := null;
  v_reversed int := 0;
  v_entry record;
  v_charge_id uuid;
begin
  select * into v_payment
  from public.payments where id = p_payment_id
  for update;

  if not found then
    raise exception 'payment not found' using errcode = 'no_data_found';
  end if;

  v_old := v_payment.status;

  if v_old = p_new_status then
    if p_stripe_event_id is not null then
      update public.stripe_events
      set processing_status = 'processed', processed_at = now()
      where id = p_stripe_event_id and processing_status = 'received';
    end if;
    return jsonb_build_object(
      'applied', false, 'reason', 'already_in_status', 'status', v_old);
  end if;

  v_allowed := case
    when v_old = 'pending'
      and p_new_status in ('processing', 'succeeded', 'failed', 'canceled')
      then true
    when v_old = 'processing'
      and p_new_status in ('succeeded', 'failed', 'canceled')
      then true
    when v_old = 'succeeded'
      and p_new_status in ('returned', 'refunded')
      then true
    else false
  end;

  if not v_allowed then
    return jsonb_build_object(
      'applied', false, 'reason', 'invalid_transition',
      'from', v_old, 'to', p_new_status);
  end if;

  update public.payments
  set status = p_new_status,
      failure_code = case
        when p_new_status in ('failed', 'returned')
          then coalesce(p_failure_code, failure_code)
        else failure_code end,
      failure_reason = case
        when p_new_status in ('failed', 'returned')
          then coalesce(p_failure_reason, failure_reason)
        else failure_reason end,
      received_at = case
        when p_new_status = 'succeeded'
          then coalesce(received_at, now())
        else received_at end
  where id = p_payment_id;

  if p_new_status = 'succeeded' then
    v_post := public.post_payment_to_ledger(p_payment_id);
  elsif p_new_status in ('returned', 'refunded') and v_old = 'succeeded' then
    -- Reverse exactly the entries this payment posted. The originals are
    -- never touched; the reversal entries carry the audit trail, and the
    -- charges re-open on their own because their paid amount counts only
    -- allocations from payments currently in 'succeeded'.
    for v_entry in
      select * from public.ledger_entries
      where source_type = 'payment' and source_id = p_payment_id
        and entry_type = 'payment'
      order by created_at
    loop
      insert into public.ledger_entries (
        association_id, fund_id, unit_id, entry_type, amount, memo,
        source_type, source_id, reverses_entry_id
      ) values (
        v_entry.association_id, v_entry.fund_id, v_entry.unit_id,
        'reversal', -v_entry.amount,
        case when p_new_status = 'returned'
          then 'Reversal — bank payment returned' ||
               coalesce(': ' || p_failure_reason, '')
          else 'Reversal — payment refunded' end,
        'payment', p_payment_id, v_entry.id
      );
      v_reversed := v_reversed + 1;
    end loop;

    for v_charge_id in
      select distinct charge_id from public.payment_allocations
      where payment_id = p_payment_id
    loop
      perform public.refresh_charge_status(v_charge_id);
    end loop;
  end if;

  if p_stripe_event_id is not null then
    update public.stripe_events
    set processing_status = 'processed', processed_at = now()
    where id = p_stripe_event_id and processing_status = 'received';
  end if;

  return jsonb_build_object(
    'applied', true, 'from', v_old, 'to', p_new_status,
    'posting', v_post, 'reversed_entries', v_reversed);
end;
$$;

-- ---------------------------------------------------------------------------
-- generate_charges — one charge per unit for the period, from the dues
-- schedule in force, split per the schedule, posted to the ledger.
-- Idempotent: the charges unique key + the ledger posting index make a
-- re-run create nothing twice. Periods: '2027-01' (monthly) or
-- '2027-Q1' (quarterly). Due date is the first day of the period; the
-- schedule's grace days live in its late-fee rule.
-- ---------------------------------------------------------------------------

create or replace function public.generate_charges(
  p_association_id uuid,
  p_period text default null
)
returns jsonb
language plpgsql
security definer
set search_path = public
as $$
declare
  v_user uuid := auth.uid();
  v_schedule public.dues_schedules%rowtype;
  v_period text := p_period;
  v_cadence dues_cadence;
  v_start date;
  v_end date;
  v_unit record;
  v_amount numeric(12,2);
  v_op numeric(12,2);
  v_res numeric(12,2);
  v_charge_id uuid;
  v_op_fund uuid;
  v_res_fund uuid;
  v_created int := 0;
  v_skipped int := 0;
  v_total numeric(12,2) := 0;
begin
  perform public.assert_board_member(p_association_id);

  if v_period is null then
    select * into v_schedule
    from public.dues_schedules
    where association_id = p_association_id and not special_assessment
      and effective_from <= current_date
      and (effective_to is null or effective_to >= current_date)
    order by effective_from desc
    limit 1;

    if not found then
      raise exception 'no active dues schedule for this association'
        using errcode = 'check_violation';
    end if;

    if v_schedule.cadence = 'monthly' then
      v_period := to_char(current_date, 'YYYY-MM');
    else
      v_period := to_char(current_date, 'YYYY') || '-Q' ||
        extract(quarter from current_date)::int;
    end if;
  end if;

  if v_period ~ '^\d{4}-Q[1-4]$' then
    v_cadence := 'quarterly';
    v_start := make_date(
      substring(v_period from 1 for 4)::int,
      (substring(v_period from 7 for 1)::int - 1) * 3 + 1, 1);
    v_end := (v_start + interval '3 months' - interval '1 day')::date;
  elsif v_period ~ '^\d{4}-\d{2}$' then
    v_cadence := 'monthly';
    v_start := (v_period || '-01')::date;
    v_end := (v_start + interval '1 month' - interval '1 day')::date;
  else
    raise exception
      'period must look like 2027-01 (monthly) or 2027-Q1 (quarterly)'
      using errcode = 'check_violation';
  end if;

  select * into v_schedule
  from public.dues_schedules
  where association_id = p_association_id and not special_assessment
    and cadence = v_cadence
    and effective_from <= v_end
    and (effective_to is null or effective_to >= v_start)
  order by effective_from desc
  limit 1;

  if not found then
    raise exception 'no % dues schedule covers period %', v_cadence, v_period
      using errcode = 'check_violation';
  end if;

  select id into v_op_fund from public.funds
  where association_id = p_association_id and is_system
    and fund_type = 'operating' and parent_fund_id is null;
  select id into v_res_fund from public.funds
  where association_id = p_association_id and is_system
    and fund_type = 'reserve' and parent_fund_id is null;

  for v_unit in
    select * from public.units
    where association_id = p_association_id
    order by unit_label
  loop
    v_amount := coalesce(v_unit.dues_amount_override, v_schedule.amount_per_unit);
    if v_schedule.amount_per_unit > 0 then
      v_op := round(
        v_amount * v_schedule.operating_portion / v_schedule.amount_per_unit, 2);
    else
      v_op := v_amount;
    end if;
    v_res := v_amount - v_op;
    v_charge_id := null;

    insert into public.charges (
      association_id, unit_id, schedule_id, period, amount,
      operating_portion, reserve_portion, due_date, status
    ) values (
      p_association_id, v_unit.id, v_schedule.id, v_period, v_amount,
      v_op, v_res, v_start, 'open'
    )
    on conflict (unit_id, period, schedule_id) do nothing
    returning id into v_charge_id;

    if v_charge_id is null then
      v_skipped := v_skipped + 1;
      continue;
    end if;

    if v_op > 0 then
      insert into public.ledger_entries (
        association_id, fund_id, unit_id, entry_type, amount, memo,
        source_type, source_id, created_by_user_id
      ) values (
        p_association_id, v_op_fund, v_unit.id, 'dues_charge', v_op,
        'Dues charge ' || v_period || ' — operating portion',
        'charge', v_charge_id, v_user
      );
    end if;

    if v_res > 0 then
      insert into public.ledger_entries (
        association_id, fund_id, unit_id, entry_type, amount, memo,
        source_type, source_id, created_by_user_id
      ) values (
        p_association_id, v_res_fund, v_unit.id, 'dues_charge', v_res,
        'Dues charge ' || v_period || ' — reserve portion',
        'charge', v_charge_id, v_user
      );
    end if;

    v_created := v_created + 1;
    v_total := v_total + v_amount;
  end loop;

  return jsonb_build_object(
    'period', v_period,
    'schedule_id', v_schedule.id,
    'created', v_created,
    'skipped', v_skipped,
    'total_amount', v_total
  );
end;
$$;

-- ---------------------------------------------------------------------------
-- apply_late_fees — posts the schedule's late_fee_rule once per overdue
-- charge. Rule shape (dues_schedules.late_fee_rule jsonb):
--   {"grace_days": 10, "fee_type": "flat",    "fee_amount": 25}
--   {"grace_days": 15, "fee_type": "percent", "fee_percent": 10,
--    "cap_amount": 50}
-- The rule the board adopted is the rule that runs; state caps are a
-- Phase 5 compliance-pack concern and are never invented here.
-- Late fees post to the operating fund against the unit.
-- ---------------------------------------------------------------------------

create or replace function public.apply_late_fees(p_association_id uuid)
returns jsonb
language plpgsql
security definer
set search_path = public
as $$
declare
  v_user uuid := auth.uid();
  v_op_fund uuid;
  v_charge record;
  v_rule jsonb;
  v_grace int;
  v_fee numeric(12,2);
  v_outstanding numeric(12,2);
  v_count int := 0;
  v_total numeric(12,2) := 0;
begin
  perform public.assert_board_member(p_association_id);

  select id into v_op_fund from public.funds
  where association_id = p_association_id and is_system
    and fund_type = 'operating' and parent_fund_id is null;

  for v_charge in
    select c.*, s.late_fee_rule
    from public.charges c
    join public.dues_schedules s on s.id = c.schedule_id
    where c.association_id = p_association_id
      and c.status in ('open', 'partially_paid')
    order by c.due_date
  loop
    v_rule := coalesce(v_charge.late_fee_rule, '{}'::jsonb);
    v_grace := coalesce((v_rule ->> 'grace_days')::int, 0);

    if current_date <= v_charge.due_date + v_grace then
      continue;
    end if;

    if exists (
      select 1 from public.ledger_entries le
      where le.source_type = 'charge' and le.source_id = v_charge.id
        and le.entry_type = 'late_fee'
    ) then
      continue;
    end if;

    select v_charge.amount - coalesce(sum(pa.amount), 0) into v_outstanding
    from public.payment_allocations pa
    join public.payments p on p.id = pa.payment_id
    where pa.charge_id = v_charge.id and p.status = 'succeeded';

    if v_outstanding <= 0 then
      continue;
    end if;

    if coalesce(v_rule ->> 'fee_type', 'flat') = 'percent' then
      v_fee := round(
        v_outstanding * coalesce((v_rule ->> 'fee_percent')::numeric, 0) / 100, 2);
    else
      v_fee := coalesce((v_rule ->> 'fee_amount')::numeric, 0);
    end if;

    if v_rule ? 'cap_amount' then
      v_fee := least(v_fee, (v_rule ->> 'cap_amount')::numeric);
    end if;

    if v_fee <= 0 then
      continue;
    end if;

    begin
      insert into public.ledger_entries (
        association_id, fund_id, unit_id, entry_type, amount, memo,
        source_type, source_id, created_by_user_id
      ) values (
        p_association_id, v_op_fund, v_charge.unit_id, 'late_fee', v_fee,
        'Late fee — ' || v_charge.period || ' dues',
        'charge', v_charge.id, v_user
      );
      v_count := v_count + 1;
      v_total := v_total + v_fee;
    exception when unique_violation then
      -- A concurrent run posted it first; the unique index is the guard.
      null;
    end;
  end loop;

  return jsonb_build_object('fees_posted', v_count, 'total_fees', v_total);
end;
$$;

-- ---------------------------------------------------------------------------
-- record_manual_payment — a check or cash payment the board received on
-- paper. Board only. Posts through the same ledger path as a Stripe
-- payment, so the books can't tell the difference — which is the point.
-- ACH/card are refused here: they must go through Stripe.
-- ---------------------------------------------------------------------------

create or replace function public.record_manual_payment(
  p_association_id uuid,
  p_unit_id uuid,
  p_charge_id uuid,
  p_method payment_method,
  p_amount numeric,
  p_received_on date default null,
  p_memo text default null
)
returns jsonb
language plpgsql
security definer
set search_path = public
as $$
declare
  v_owner uuid;
  v_payment_id uuid;
  v_post jsonb;
begin
  perform public.assert_board_member(p_association_id);

  if p_method in ('ach', 'card') then
    raise exception 'bank and card payments must go through Stripe'
      using errcode = 'check_violation';
  end if;

  if p_amount is null or p_amount <= 0 then
    raise exception 'amount must be positive' using errcode = 'check_violation';
  end if;

  if not exists (
    select 1 from public.units
    where id = p_unit_id and association_id = p_association_id
  ) then
    raise exception 'unit does not belong to this association'
      using errcode = 'check_violation';
  end if;

  select id into v_owner from public.owners
  where unit_id = p_unit_id and ownership_end is null;

  insert into public.payments (
    association_id, unit_id, owner_id, charge_id, method, amount,
    processing_fee, status, received_at
  ) values (
    p_association_id, p_unit_id, v_owner, p_charge_id, p_method, p_amount,
    0, 'succeeded', coalesce(p_received_on, current_date)::timestamptz
  )
  returning id into v_payment_id;

  v_post := public.post_payment_to_ledger(v_payment_id);

  return jsonb_build_object(
    'payment_id', v_payment_id, 'posting', v_post,
    'memo', coalesce(p_memo, ''));
end;
$$;

-- ---------------------------------------------------------------------------
-- create_owner_payment — the pay flow's record. Called by the pay page's
-- server action AFTER the fee quote has been rendered to the payer; the
-- fee_disclosed_at stamp below is the proof of that disclosure.
-- Validates: caller is the unit's current owner or a board member; a
-- card payment requires the board to have enabled cards; an ACH fee can
-- never exceed Stripe's $5 cap (a bigger number is not Stripe's cost).
-- ---------------------------------------------------------------------------

create or replace function public.create_owner_payment(
  p_association_id uuid,
  p_unit_id uuid,
  p_charge_id uuid,
  p_method payment_method,
  p_amount numeric,
  p_processing_fee numeric
)
returns uuid
language plpgsql
security definer
set search_path = public
as $$
declare
  v_user uuid := auth.uid();
  v_owner uuid;
  v_cards_enabled boolean;
  v_payment_id uuid;
begin
  if v_user is null then
    raise exception 'not authenticated' using errcode = 'insufficient_privilege';
  end if;

  if p_method not in ('ach', 'card') then
    raise exception 'online payments are bank (ACH) or card only'
      using errcode = 'check_violation';
  end if;

  if p_amount is null or p_amount <= 0 then
    raise exception 'amount must be positive' using errcode = 'check_violation';
  end if;

  if p_processing_fee is null or p_processing_fee < 0
     or p_processing_fee >= p_amount then
    raise exception 'processing fee must be at least 0 and less than the amount'
      using errcode = 'check_violation';
  end if;

  if p_method = 'ach' and p_processing_fee > 5.00 then
    raise exception 'an ACH fee can never exceed Stripe''s $5 cap'
      using errcode = 'check_violation';
  end if;

  select cards_enabled into v_cards_enabled
  from public.associations where id = p_association_id;

  if not found then
    raise exception 'association not found' using errcode = 'no_data_found';
  end if;

  if p_method = 'card' and not v_cards_enabled then
    raise exception 'this association has not enabled card payments'
      using errcode = 'check_violation';
  end if;

  if not exists (
    select 1 from public.units
    where id = p_unit_id and association_id = p_association_id
  ) then
    raise exception 'unit does not belong to this association'
      using errcode = 'check_violation';
  end if;

  select id into v_owner from public.owners
  where unit_id = p_unit_id and ownership_end is null;

  if not (
    public.is_association_board_member(p_association_id)
    or (v_owner is not null and exists (
      select 1 from public.owners o
      where o.id = v_owner and o.portal_user_id = v_user
    ))
  ) then
    raise exception 'only the unit''s owner or a board member can start this payment'
      using errcode = 'insufficient_privilege';
  end if;

  if p_charge_id is not null and not exists (
    select 1 from public.charges
    where id = p_charge_id and unit_id = p_unit_id
      and association_id = p_association_id
  ) then
    raise exception 'charge does not belong to this unit'
      using errcode = 'check_violation';
  end if;

  insert into public.payments (
    association_id, unit_id, owner_id, charge_id, method, amount,
    processing_fee, fee_disclosed_at, status
  ) values (
    p_association_id, p_unit_id, v_owner, p_charge_id, p_method, p_amount,
    p_processing_fee, now(), 'pending'
  )
  returning id into v_payment_id;

  return v_payment_id;
end;
$$;

-- ---------------------------------------------------------------------------
-- run_reconciliation — the mirror vs. the books. The mirror is the
-- payments table (what Stripe told us); the books are the ledger (what
-- we posted). Both directions are checked: a succeeded payment whose
-- ledger entries don't net to its dues portion, and ledger payment
-- entries with no payment behind them (orphans). Date-scoped runs scope
-- the totals; the orphan scan is always all-time — an orphan entry is a
-- problem whenever it happened.
-- ---------------------------------------------------------------------------

create or replace function public.run_reconciliation(
  p_association_id uuid,
  p_from date default null,
  p_to date default null
)
returns jsonb
language plpgsql
security definer
set search_path = public
as $$
declare
  v_user uuid := auth.uid();
  v_mirror numeric(12,2);
  v_ledger numeric(12,2);
  v_payment record;
  v_net numeric(12,2);
  v_orphans jsonb;
  v_mismatched jsonb := '[]'::jsonb;
  v_status reconciliation_status;
  v_run_id uuid;
begin
  perform public.assert_bookkeeper(p_association_id);

  select coalesce(sum(amount - processing_fee), 0) into v_mirror
  from public.payments
  where association_id = p_association_id
    and posted_at is not null and status = 'succeeded'
    and (p_from is null or coalesce(received_at, created_at)::date >= p_from)
    and (p_to is null or coalesce(received_at, created_at)::date <= p_to);

  select coalesce(-sum(amount), 0) into v_ledger
  from public.ledger_entries
  where association_id = p_association_id and source_type = 'payment'
    and (p_from is null or created_at::date >= p_from)
    and (p_to is null or created_at::date <= p_to);

  for v_payment in
    select * from public.payments
    where association_id = p_association_id and status = 'succeeded'
      and (p_from is null or coalesce(received_at, created_at)::date >= p_from)
      and (p_to is null or coalesce(received_at, created_at)::date <= p_to)
  loop
    if v_payment.posted_at is null then
      v_mismatched := v_mismatched || jsonb_build_object(
        'payment_id', v_payment.id,
        'reason', 'succeeded_but_not_posted');
      continue;
    end if;

    select coalesce(-sum(amount), 0) into v_net
    from public.ledger_entries
    where source_type = 'payment' and source_id = v_payment.id;

    if v_net <> v_payment.amount - v_payment.processing_fee then
      v_mismatched := v_mismatched || jsonb_build_object(
        'payment_id', v_payment.id,
        'reason', 'ledger_net_differs_from_dues_portion',
        'expected', v_payment.amount - v_payment.processing_fee,
        'ledger_net', v_net);
    end if;
  end loop;

  select coalesce(
    jsonb_agg(jsonb_build_object(
      'entry_id', le.id, 'amount', le.amount, 'fund_id', le.fund_id)),
    '[]'::jsonb)
  into v_orphans
  from public.ledger_entries le
  where le.association_id = p_association_id
    and le.source_type = 'payment' and le.entry_type = 'payment'
    and not exists (
      select 1 from public.payments p where p.id = le.source_id);

  v_status := case
    when v_ledger - v_mirror = 0
      and jsonb_array_length(v_mismatched) = 0
      and jsonb_array_length(v_orphans) = 0
    then 'matched'::reconciliation_status
    else 'mismatch'::reconciliation_status
  end;

  insert into public.reconciliation_runs (
    association_id, period_from, period_to, mirror_total, ledger_total,
    difference, status, details, created_by_user_id
  ) values (
    p_association_id, p_from, p_to, v_mirror, v_ledger,
    v_ledger - v_mirror, v_status,
    jsonb_build_object(
      'mismatched_payments', v_mismatched,
      'orphan_entries', v_orphans),
    v_user
  )
  returning id into v_run_id;

  return jsonb_build_object(
    'run_id', v_run_id,
    'status', v_status,
    'mirror_total', v_mirror,
    'ledger_total', v_ledger,
    'difference', v_ledger - v_mirror,
    'mismatched_payments', v_mismatched,
    'orphan_entries', v_orphans
  );
end;
$$;

-- ---------------------------------------------------------------------------
-- unit_ageing — delinquency buckets. Outstanding per charge counts only
-- allocations from payments currently 'succeeded', so a returned payment
-- ages its charges again automatically. total_balance is the unit's full
-- ledger balance (charges + late fees - payments), which can exceed
-- total_outstanding by the late fees — both numbers are shown.
-- ---------------------------------------------------------------------------

create or replace view public.unit_ageing
  with (security_invoker = true) as
with outstanding as (
  select
    c.association_id,
    c.unit_id,
    c.due_date,
    c.amount - coalesce((
      select sum(pa.amount)
      from public.payment_allocations pa
      join public.payments p on p.id = pa.payment_id
      where pa.charge_id = c.id and p.status = 'succeeded'
    ), 0) as outstanding
  from public.charges c
  where c.status <> 'written_off'
)
select
  u.association_id,
  u.id as unit_id,
  u.unit_label,
  coalesce((
    select sum(le.amount) from public.ledger_entries le
    where le.unit_id = u.id
  ), 0)::numeric(12,2) as total_balance,
  coalesce(sum(o.outstanding) filter (
    where o.outstanding > 0 and current_date - o.due_date <= 0),
    0)::numeric(12,2) as current_amount,
  coalesce(sum(o.outstanding) filter (
    where o.outstanding > 0 and current_date - o.due_date between 1 and 30),
    0)::numeric(12,2) as days_1_30,
  coalesce(sum(o.outstanding) filter (
    where o.outstanding > 0 and current_date - o.due_date between 31 and 60),
    0)::numeric(12,2) as days_31_60,
  coalesce(sum(o.outstanding) filter (
    where o.outstanding > 0 and current_date - o.due_date between 61 and 90),
    0)::numeric(12,2) as days_61_90,
  coalesce(sum(o.outstanding) filter (
    where o.outstanding > 0 and current_date - o.due_date > 90),
    0)::numeric(12,2) as days_over_90,
  coalesce(sum(o.outstanding) filter (where o.outstanding > 0),
    0)::numeric(12,2) as total_outstanding,
  min(o.due_date) filter (where o.outstanding > 0) as oldest_due_date
from public.units u
left join outstanding o on o.unit_id = u.id
group by u.association_id, u.id, u.unit_label;

-- ---------------------------------------------------------------------------
-- Execute grants. The helpers and the posting routine are internal: the
-- definer functions above call them as the function owner. The state
-- machine is service_role only — no signed-in user can drive it.
-- ---------------------------------------------------------------------------

revoke execute on function public.assert_board_member(uuid) from public;
revoke execute on function public.assert_bookkeeper(uuid) from public;
revoke execute on function public.refresh_charge_status(uuid) from public;
revoke execute on function public.post_payment_to_ledger(uuid) from public;
revoke execute on function
  public.apply_payment_transition(uuid, payment_status, text, text, text)
  from public;

grant execute on function
  public.apply_payment_transition(uuid, payment_status, text, text, text)
  to service_role;

grant execute on function public.generate_charges(uuid, text) to authenticated;
grant execute on function public.apply_late_fees(uuid) to authenticated;
grant execute on function public.record_manual_payment(
  uuid, uuid, uuid, payment_method, numeric, date, text) to authenticated;
grant execute on function public.create_owner_payment(
  uuid, uuid, uuid, payment_method, numeric, numeric) to authenticated;
grant execute on function public.run_reconciliation(uuid, date, date)
  to authenticated;
