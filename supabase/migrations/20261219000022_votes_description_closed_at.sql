-- ============================================================================
-- DuesLedger — Migration 22: votes description/closed_at + the treasurer's
-- memo lands in the ledger.
--
-- Two drifts between the Phase 4 code and the live schema, both found by
-- the Dec 19 live shakedown:
--
-- * votes: migration 13 created the table WITHOUT the `description` and
--   `closed_at` columns the app has always used — the board page selects
--   both, createVote inserts `description`, setVoteStatus stamps
--   `closed_at` on close, and the owner portal selects both. Creating a
--   poll failed live with a schema-cache error. The columns are added
--   here (nullable; a vote simply may carry no details and no close
--   stamp yet) — the feature is NOT stripped to match the old schema.
--
-- * record_manual_payment: the RPC has accepted p_memo since Phase 2,
--   but never persisted it — the treasurer's note ("check received at
--   the annual meeting") was echoed back in the result and dropped.
--   The memo now rides into the books at posting time:
--   post_payment_to_ledger gains a defaulted p_memo parameter and
--   weaves it into the memo of the entries it INSERTs. It cannot be
--   appended afterwards — block_ledger_mutation refuses UPDATEs on
--   ledger_entries outright, which is the immutability rule doing its
--   job. The old one-argument signature is dropped first (the
--   migration 14 pattern) so no overload pair ever exists; every
--   existing internal call resolves unchanged against the default.
--   record_manual_payment is recreated to pass its p_memo through.
--   Its signature is unchanged (p_check_number already lands on the
--   payment row).
-- ============================================================================

-- ---------------------------------------------------------------------------
-- votes: the two columns the Phase 4 code was written against.
-- ---------------------------------------------------------------------------

alter table public.votes
  add column if not exists description text;

alter table public.votes
  add column if not exists closed_at timestamptz;

-- ---------------------------------------------------------------------------
-- post_payment_to_ledger — recreated from migration 08 with ONE added
-- parameter, p_memo (defaulted, appended last). When a memo is given
-- (today only record_manual_payment passes one), it is appended to
-- each posted entry's memo at insert time:
--   'Payment received — operating portion — <memo>'
-- Allocation, splitting, and the already-posted guard are byte-for-byte
-- the migration 08 path.
-- ---------------------------------------------------------------------------

drop function public.post_payment_to_ledger(uuid);

create or replace function public.post_payment_to_ledger(
  p_payment_id uuid,
  p_memo text default null
)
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
  v_memo_suffix text := '';
  i int;
begin
  if p_memo is not null and trim(p_memo) <> '' then
    v_memo_suffix := ' — ' || trim(p_memo);
  end if;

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
      -v_op_total, 'Payment received — operating portion' || v_memo_suffix,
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
      -v_res_total, 'Payment received — reserve portion' || v_memo_suffix,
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

revoke execute on function public.post_payment_to_ledger(uuid, text)
  from public;

-- ---------------------------------------------------------------------------
-- record_manual_payment — recreated from migration 14 with ONE change:
-- the posting call now passes p_memo through to post_payment_to_ledger
-- (above). Everything else — the board gate, the Stripe-method
-- refusal, the payment insert with its check number — is byte-for-byte
-- the migration 14 path.
-- ---------------------------------------------------------------------------

create or replace function public.record_manual_payment(
  p_association_id uuid,
  p_unit_id uuid,
  p_charge_id uuid,
  p_method payment_method,
  p_amount numeric,
  p_received_on date default null,
  p_memo text default null,
  p_check_number text default null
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
    processing_fee, status, received_at, check_number
  ) values (
    p_association_id, p_unit_id, v_owner, p_charge_id, p_method, p_amount,
    0, 'succeeded', coalesce(p_received_on, current_date)::timestamptz,
    nullif(trim(p_check_number), '')
  )
  returning id into v_payment_id;

  v_post := public.post_payment_to_ledger(v_payment_id, p_memo);

  return jsonb_build_object(
    'payment_id', v_payment_id, 'posting', v_post,
    'memo', coalesce(p_memo, ''));
end;
$$;

grant execute on function public.record_manual_payment(
  uuid, uuid, uuid, payment_method, numeric, date, text, text)
  to authenticated;
