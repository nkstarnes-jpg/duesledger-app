-- =====================================================================
-- DuesLedger — Migration 24: fund CASH balances (Phase 6 display rule)
--
-- The books stay accrual: fund_balances (migration 05) is still the
-- ledger's own sum per fund and still drives the export and the
-- treasurer packet — the records of what was billed and what it was
-- settled with. But a board deciding what it can spend needs CASH:
-- money that has actually arrived, minus money that has actually gone
-- out. Billed-but-uncollected dues are not spendable. So every
-- board-facing fund figure now reads the cash view defined here, and
-- "owed by owners" is reported as its own number by the app.
--
-- Cash contribution of each ledger entry type (signs verified against
-- the posting functions in migrations 06, 11, 14 and 22):
--
--   dues_charge      $0 — a bill. No money moved.
--   late_fee         $0 — a bigger bill. No money moved.
--   payment          −amount — payment entries are stored NEGATIVE
--                    (they net against charges in the book model), so
--                    cash in is the negation of the stored amount. The
--                    stored amount is already net of the processing
--                    fee (post_payment_to_ledger), which is exactly
--                    what lands in the bank. Pending/unsettled payments
--                    never post ledger entries — post_payment_to_ledger
--                    runs only on the transition INTO succeeded inside
--                    apply_payment_transition — so they are excluded
--                    from cash by construction.
--   expense          amount (stored negative) — money paid out.
--   transfer         amount — transfers are a ledgered pair (negative
--                    out of the source fund, positive into the
--                    destination), so the stored amount per fund IS
--                    the cash movement for that fund.
--   opening_balance  amount when the entry names no unit (the
--                    association's own opening cash position, e.g. the
--                    seed entries); $0 when it names a unit — those
--                    entries are what the unit owed at import, a
--                    receivable, not cash.
--   adjustment       amount when the entry names no unit (a direct
--                    signed correction to a fund's holdings); $0 when
--                    it names a unit (a correction to what the unit
--                    owes). No production posting function writes
--                    adjustment entries today; this fixes the rule
--                    before one does.
--   reversal         the negation of the ORIGINAL entry's cash
--                    contribution, whatever type the original was:
--                    reversing a charge or a fee moves $0, reversing
--                    a payment takes the collected cash back out,
--                    reversing an expense puts it back. (Production
--                    writers already store reversal amount = −original
--                    amount; deriving from the original keeps the rule
--                    true even where the stored sign convention would
--                    mislead — e.g. a charge reversal is stored
--                    negative but must not read as money spent.)
-- =====================================================================

-- ---------------------------------------------------------------------
-- ledger_entry_cash_amount — the one definition of an entry's cash
-- contribution, shared by the view, the per-fund helper, and the
-- balance verification below so they can never drift apart. Pure: it
-- reads only its arguments (the entry, and the entry it reverses).
-- ---------------------------------------------------------------------

create or replace function public.ledger_entry_cash_amount(
  e public.ledger_entries,
  orig public.ledger_entries
)
returns numeric
language sql
immutable
as $$
  select case
    when e is null then 0
    when e.entry_type = 'dues_charge' then 0
    when e.entry_type = 'late_fee' then 0
    when e.entry_type = 'payment' then -e.amount
    when e.entry_type = 'expense' then e.amount
    when e.entry_type = 'transfer' then e.amount
    when e.entry_type = 'opening_balance' then
      case when e.unit_id is null then e.amount else 0 end
    when e.entry_type = 'adjustment' then
      case when e.unit_id is null then e.amount else 0 end
    when e.entry_type = 'reversal' then
      -1 * (
        case
          when orig is null then 0
          when orig.entry_type = 'dues_charge' then 0
          when orig.entry_type = 'late_fee' then 0
          when orig.entry_type = 'payment' then -orig.amount
          when orig.entry_type = 'expense' then orig.amount
          when orig.entry_type = 'transfer' then orig.amount
          when orig.entry_type = 'opening_balance' then
            case when orig.unit_id is null then orig.amount else 0 end
          when orig.entry_type = 'adjustment' then
            case when orig.unit_id is null then orig.amount else 0 end
          else 0
        end
      )
    else 0
  end;
$$;

revoke execute on function public.ledger_entry_cash_amount(
  public.ledger_entries, public.ledger_entries) from public;

-- Authenticated callers need EXECUTE because fund_cash_balances is a
-- security_invoker view: the function runs with the caller's rights.
-- It is pure and only reads the two rows handed to it (rows the caller
-- already sees under RLS), so the grant exposes nothing new.
grant execute on function public.ledger_entry_cash_amount(
  public.ledger_entries, public.ledger_entries) to authenticated;
grant execute on function public.ledger_entry_cash_amount(
  public.ledger_entries, public.ledger_entries) to service_role;

-- ---------------------------------------------------------------------
-- fund_cash_balances — same shape as fund_balances, cash per fund.
-- A derived view over the ledger, never a stored number. RLS rides
-- the caller's rights (security_invoker), exactly like fund_balances.
-- ---------------------------------------------------------------------

create view public.fund_cash_balances
with (security_invoker = true) as
select
  f.association_id,
  f.id as fund_id,
  f.fund_type,
  f.name,
  f.parent_fund_id,
  f.is_system,
  coalesce(sum(public.ledger_entry_cash_amount(le, orig)), 0)::numeric(12,2)
    as balance
from public.funds f
left join public.ledger_entries le on le.fund_id = f.id
left join public.ledger_entries orig on orig.id = le.reverses_entry_id
group by f.association_id, f.id, f.fund_type, f.name, f.parent_fund_id,
  f.is_system;

grant select on public.fund_cash_balances to authenticated;

-- ---------------------------------------------------------------------
-- fund_cash_balance — the definer-side twin of fund_ledger_balance
-- (migration 11), for the definer functions below. Internal only.
-- ---------------------------------------------------------------------

create or replace function public.fund_cash_balance(p_fund_id uuid)
returns numeric
language sql
stable
security definer
set search_path = public
as $$
  select coalesce(sum(public.ledger_entry_cash_amount(le, orig)), 0)
    ::numeric(12,2)
  from public.ledger_entries le
  left join public.ledger_entries orig on orig.id = le.reverses_entry_id
  where le.fund_id = p_fund_id;
$$;

revoke execute on function public.fund_cash_balance(uuid) from public;

-- ---------------------------------------------------------------------
-- association_reserve_status — recreated from migration 10 with ONE
-- change: the reserve total is now CASH in the reserve funds (the
-- view above), not the accrual book balance. The study target math
-- is unchanged. Every reserve-health display (board home, reserves
-- page, treasurer packet, owner summary) reads this view or the same
-- cash rule, so they all agree.
-- ---------------------------------------------------------------------

create or replace view public.association_reserve_status
  with (security_invoker = true) as
with reserve_totals as (
  select association_id, coalesce(sum(balance), 0)::numeric(12,2) as reserve_balance
  from public.fund_cash_balances
  where fund_type = 'reserve'
  group by association_id
),
latest_study as (
  select distinct on (s.association_id)
    s.association_id, s.id as study_id, s.study_type, s.study_date,
    s.next_due_date, f.required_total, f.component_count
  from public.reserve_studies s
  join public.reserve_study_funding f on f.study_id = s.id
  order by s.association_id, s.study_date desc, s.created_at desc
)
select
  a.id as association_id,
  coalesce(rt.reserve_balance, 0)::numeric(12,2) as reserve_balance,
  ls.study_id,
  ls.study_type,
  ls.study_date,
  ls.next_due_date,
  ls.component_count,
  ls.required_total,
  case
    when ls.study_id is null or ls.required_total is null
      or ls.required_total = 0 then null
    else round(coalesce(rt.reserve_balance, 0) * 100 / ls.required_total, 2)
  end as percent_funded,
  case
    when ls.study_id is null or ls.required_total is null then null
    else greatest(ls.required_total - coalesce(rt.reserve_balance, 0), 0)::numeric(12,2)
  end as shortfall,
  case
    when ls.study_id is null or ls.required_total is null
      or ls.required_total = 0 then null
    else coalesce(rt.reserve_balance, 0) < ls.required_total
  end as underfunded
from public.associations a
left join reserve_totals rt on rt.association_id = a.id
left join latest_study ls on ls.association_id = a.id;

-- ---------------------------------------------------------------------
-- refresh_fund_balance_cache — recreated from migration 11 with ONE
-- change: the cache now holds CASH per fund, so the bank page's
-- "saved balance" is the same cash figure every other screen shows,
-- and verification below compares like with like.
-- ---------------------------------------------------------------------

create or replace function public.refresh_fund_balance_cache(
  p_association_id uuid
)
returns jsonb
language plpgsql
security definer
set search_path = public
as $$
declare
  v_count int := 0;
  v_fund record;
begin
  perform public.assert_bookkeeper(p_association_id);

  for v_fund in
    select id from public.funds where association_id = p_association_id
  loop
    insert into public.fund_balance_cache (fund_id, association_id, cached_balance, refreshed_at)
    values (v_fund.id, p_association_id, public.fund_cash_balance(v_fund.id), now())
    on conflict (fund_id) do update
      set cached_balance = excluded.cached_balance,
          refreshed_at = excluded.refreshed_at;
    v_count := v_count + 1;
  end loop;

  return jsonb_build_object('funds_refreshed', v_count);
end;
$$;

-- ---------------------------------------------------------------------
-- run_balance_verification — recreated from migration 11 on the cash
-- rule: per fund, the direct cash total must equal the saved (cached)
-- cash balance and the by-type aggregation of cash contributions.
-- The by-type breakdown groups each entry's CASH contribution under
-- its effective type — a reversal counts under the type of the entry
-- it reverses — so the breakdown still sums to the fund total, and a
-- reversed charge shows up as $0 of cash movement, never as money
-- spent. The association identity is likewise over cash: the funds
-- together must account for the cash contribution of every entry.
-- ---------------------------------------------------------------------

create or replace function public.run_balance_verification(
  p_association_id uuid
)
returns jsonb
language plpgsql
security definer
set search_path = public
as $$
declare
  v_user uuid := auth.uid();
  v_fund record;
  v_direct numeric(12,2);
  v_by_type jsonb;
  v_by_type_total numeric(12,2);
  v_cached numeric(12,2);
  v_funds jsonb := '[]'::jsonb;
  v_checked int := 0;
  v_mismatched int := 0;
  v_all_entries numeric(12,2);
  v_fund_sum numeric(12,2) := 0;
  v_status reconciliation_status;
  v_run_id uuid;
begin
  perform public.assert_bookkeeper(p_association_id);

  for v_fund in
    select * from public.funds
    where association_id = p_association_id
    order by fund_type, name
  loop
    v_direct := public.fund_cash_balance(v_fund.id);

    select
      coalesce(jsonb_object_agg(t.entry_type, t.total), '{}'::jsonb),
      coalesce(sum(t.total), 0)
    into v_by_type, v_by_type_total
    from (
      select eff.entry_type::text as entry_type,
        sum(eff.cash_amount)::numeric(12,2) as total
      from (
        select
          case when le.entry_type = 'reversal'
            then orig.entry_type else le.entry_type end as entry_type,
          public.ledger_entry_cash_amount(le, orig) as cash_amount
        from public.ledger_entries le
        left join public.ledger_entries orig
          on orig.id = le.reverses_entry_id
        where le.fund_id = v_fund.id
      ) eff
      group by eff.entry_type
    ) t;

    select cached_balance into v_cached
    from public.fund_balance_cache where fund_id = v_fund.id;

    v_checked := v_checked + 1;
    v_fund_sum := v_fund_sum + v_direct;

    if v_cached is null or v_cached <> v_direct
       or v_by_type_total <> v_direct then
      v_mismatched := v_mismatched + 1;
    end if;

    v_funds := v_funds || jsonb_build_object(
      'fund_id', v_fund.id,
      'name', v_fund.name,
      'fund_type', v_fund.fund_type,
      'ledger_total', v_direct,
      'by_type', v_by_type,
      'cached_balance', v_cached,
      'difference', case when v_cached is null then null
                         else v_cached - v_direct end,
      'problem', case
        when v_cached is null then 'cache_missing'
        when v_cached <> v_direct then 'cache_differs_from_ledger'
        when v_by_type_total <> v_direct then 'aggregation_mismatch'
        else null end
    );
  end loop;

  -- Association identity: the funds together must account for the
  -- cash contribution of every ledger entry the association has.
  select coalesce(sum(public.ledger_entry_cash_amount(le, orig)), 0)
  into v_all_entries
  from public.ledger_entries le
  left join public.ledger_entries orig on orig.id = le.reverses_entry_id
  where le.association_id = p_association_id;

  v_status := case
    when v_mismatched = 0 and v_fund_sum = v_all_entries
    then 'matched'::reconciliation_status
    else 'mismatch'::reconciliation_status
  end;

  insert into public.balance_verification_runs (
    association_id, status, funds_checked, funds_mismatched, details,
    created_by_user_id
  ) values (
    p_association_id, v_status, v_checked, v_mismatched,
    jsonb_build_object(
      'funds', v_funds,
      'funds_ledger_total', v_fund_sum,
      'all_entries_total', v_all_entries),
    v_user
  )
  returning id into v_run_id;

  perform public.log_audit(
    p_association_id, 'balance_verification', 'balance_verification_run',
    v_run_id,
    jsonb_build_object('status', v_status, 'funds_checked', v_checked,
                       'funds_mismatched', v_mismatched));

  return jsonb_build_object(
    'run_id', v_run_id,
    'status', v_status,
    'funds_checked', v_checked,
    'funds_mismatched', v_mismatched,
    'funds', v_funds
  );
end;
$$;

-- ---------------------------------------------------------------------
-- post_fund_transfer — recreated from migration 11 with ONE change:
-- the source-fund guard and the returned balances use CASH, so a
-- board can only move money that has actually arrived — the same
-- figure the screens show. The ledgered pair it writes is unchanged
-- (transfers move cash dollar for dollar, so book and cash agree on
-- the entries themselves).
-- ---------------------------------------------------------------------

create or replace function public.post_fund_transfer(
  p_association_id uuid,
  p_from_fund_id uuid,
  p_to_fund_id uuid,
  p_amount numeric,
  p_memo text default ''
)
returns jsonb
language plpgsql
security definer
set search_path = public
as $$
declare
  v_user uuid := auth.uid();
  v_from public.funds%rowtype;
  v_to public.funds%rowtype;
  v_balance numeric(12,2);
  v_out boolean;
  v_transfer_id uuid;
begin
  perform public.assert_board_member(p_association_id);

  if p_amount is null or p_amount <= 0 then
    raise exception 'transfer amount must be positive'
      using errcode = 'check_violation';
  end if;
  if p_from_fund_id = p_to_fund_id then
    raise exception 'a transfer needs two different funds'
      using errcode = 'check_violation';
  end if;

  select * into v_from from public.funds where id = p_from_fund_id;
  select * into v_to from public.funds where id = p_to_fund_id;
  if v_from is null or v_to is null
     or v_from.association_id <> p_association_id
     or v_to.association_id <> p_association_id then
    raise exception 'both funds must belong to this association'
      using errcode = 'check_violation';
  end if;

  v_balance := public.fund_cash_balance(p_from_fund_id);
  if p_amount > v_balance then
    raise exception 'the % fund holds % — a transfer cannot move money the fund does not have',
      v_from.name, v_balance using errcode = 'check_violation';
  end if;

  v_out := v_from.fund_type = 'reserve' and v_to.fund_type = 'operating';

  insert into public.fund_transfers (
    association_id, from_fund_id, to_fund_id, amount, memo,
    out_of_reserve, created_by_user_id
  ) values (
    p_association_id, p_from_fund_id, p_to_fund_id, p_amount,
    coalesce(p_memo, ''), v_out, v_user
  )
  returning id into v_transfer_id;

  insert into public.ledger_entries (
    association_id, fund_id, unit_id, entry_type, amount, memo,
    source_type, source_id, created_by_user_id
  ) values (
    p_association_id, p_from_fund_id, null, 'transfer', -p_amount,
    'Transfer to ' || v_to.name ||
      case when coalesce(p_memo, '') = '' then '' else ' — ' || p_memo end,
    'transfer', v_transfer_id, v_user
  ), (
    p_association_id, p_to_fund_id, null, 'transfer', p_amount,
    'Transfer from ' || v_from.name ||
      case when coalesce(p_memo, '') = '' then '' else ' — ' || p_memo end,
    'transfer', v_transfer_id, v_user
  );

  perform public.log_audit(
    p_association_id, 'fund_transfer', 'fund_transfer', v_transfer_id,
    jsonb_build_object(
      'from_fund', v_from.name, 'to_fund', v_to.name,
      'amount', p_amount, 'out_of_reserve', v_out));

  return jsonb_build_object(
    'transfer_id', v_transfer_id,
    'out_of_reserve', v_out,
    'from_balance', public.fund_cash_balance(p_from_fund_id),
    'to_balance', public.fund_cash_balance(p_to_fund_id)
  );
end;
$$;

-- ---------------------------------------------------------------------
-- get_owner_association_summary — recreated from migration 17 with
-- ONE change: the operating/reserve totals are CASH (summed per fund
-- through the same helper), so the reserve-health line an owner sees
-- compares the study against money actually in the reserve fund —
-- the same cash rule as the board's own screens.
-- ---------------------------------------------------------------------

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
    coalesce(sum(public.fund_cash_balance(f.id))
      filter (where f.fund_type = 'operating'), 0),
    coalesce(sum(public.fund_cash_balance(f.id))
      filter (where f.fund_type = 'reserve'), 0)
  into v_operating, v_reserve
  from public.funds f
  where f.association_id = p_association_id;

  -- Latest study + its components' required total (the Phase 3 math,
  -- recomputed here so the caller's RLS slice cannot skew it).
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

-- ---------------------------------------------------------------------
-- generate_treasurer_packet — recreated VERBATIM from migration 11
-- with ONE change: the snapshot's reserve percent / shortfall /
-- underfunded are computed from the packet's own book totals
-- (v_res_total, the accrual sum the snapshot itself carries) instead
-- of reading association_reserve_status. That view is cash-based now
-- (above), and the packet is a frozen books document — its fund
-- balances are book balances, so its funded picture must be the book
-- picture or the document would contradict itself. The live screens
-- show the cash picture; the packet and the export stay the books.
-- ---------------------------------------------------------------------

create or replace function public.generate_treasurer_packet(
  p_association_id uuid,
  p_kind treasurer_packet_kind default 'treasurer_packet',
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
  v_assoc public.associations%rowtype;
  v_snapshot jsonb;
  v_packet_id uuid;
  v_funds jsonb;
  v_op_total numeric(12,2);
  v_res_total numeric(12,2);
  v_ledger_period jsonb;
  v_ledger_all jsonb;
  v_budget jsonb;
  v_delinquency jsonb;
  v_roster jsonb;
  v_reserve jsonb;
  v_transfers jsonb;
  v_bank jsonb;
  v_handover jsonb := null;
begin
  perform public.assert_bookkeeper(p_association_id);

  select * into v_assoc from public.associations where id = p_association_id;
  if not found then
    raise exception 'association not found' using errcode = 'no_data_found';
  end if;

  -- Fund balances, straight from the ledger.
  select
    coalesce(jsonb_agg(fb order by fb.fund_type, fb.name), '[]'::jsonb),
    coalesce(sum(fb.balance) filter (where fb.fund_type = 'operating'), 0),
    coalesce(sum(fb.balance) filter (where fb.fund_type = 'reserve'), 0)
  into v_funds, v_op_total, v_res_total
  from (
    select f.id as fund_id, f.fund_type, f.name, f.parent_fund_id,
           f.is_system,
           coalesce(sum(le.amount), 0)::numeric(12,2) as balance
    from public.funds f
    left join public.ledger_entries le on le.fund_id = f.id
    where f.association_id = p_association_id
    group by f.id, f.fund_type, f.name, f.parent_fund_id, f.is_system
  ) fb;

  -- Ledger summary: totals by entry type, for the period and all time.
  select coalesce(jsonb_object_agg(t.entry_type, t.total), '{}'::jsonb)
  into v_ledger_period
  from (
    select entry_type::text as entry_type, sum(amount)::numeric(12,2) as total
    from public.ledger_entries
    where association_id = p_association_id
      and (p_from is null or created_at::date >= p_from)
      and (p_to is null or created_at::date <= p_to)
    group by entry_type
  ) t;

  select coalesce(jsonb_object_agg(t.entry_type, t.total), '{}'::jsonb)
  into v_ledger_all
  from (
    select entry_type::text as entry_type, sum(amount)::numeric(12,2) as total
    from public.ledger_entries
    where association_id = p_association_id
    group by entry_type
  ) t;

  -- Budget vs. actual, honestly scoped: the "budget" is the dues the
  -- board billed for the period (charges, split by fund); the "actual"
  -- is what owners actually paid against those charges.
  select jsonb_build_object(
    'charges_count', count(*),
    'billed', coalesce(sum(c.amount), 0),
    'billed_operating', coalesce(sum(c.operating_portion), 0),
    'billed_reserve', coalesce(sum(c.reserve_portion), 0)
  ) into v_budget
  from public.charges c
  where c.association_id = p_association_id
    and (p_from is null or c.due_date >= p_from)
    and (p_to is null or c.due_date <= p_to);
  -- Collected: what owners actually paid (succeeded payments) against
  -- the charges billed in the period.
  v_budget := v_budget || jsonb_build_object(
    'collected', coalesce((
      select sum(pa.amount)
      from public.payment_allocations pa
      join public.payments p on p.id = pa.payment_id
      join public.charges c on c.id = pa.charge_id
      where c.association_id = p_association_id
        and p.status = 'succeeded'
        and (p_from is null or c.due_date >= p_from)
        and (p_to is null or c.due_date <= p_to)
    ), 0));
  v_budget := v_budget || jsonb_build_object(
    'collection_rate', case
      when (v_budget ->> 'billed')::numeric > 0
      then round((v_budget ->> 'collected')::numeric * 100
                 / (v_budget ->> 'billed')::numeric, 2)
      else null end);

  -- Delinquency ageing (same math as the unit_ageing view, inlined so
  -- the snapshot does not depend on the caller's RLS slice).
  with outstanding as (
    select
      c.unit_id, c.due_date,
      c.amount - coalesce((
        select sum(pa.amount)
        from public.payment_allocations pa
        join public.payments p on p.id = pa.payment_id
        where pa.charge_id = c.id and p.status = 'succeeded'
      ), 0) as outstanding
    from public.charges c
    where c.association_id = p_association_id
      and c.status <> 'written_off'
  ),
  per_unit as (
    select
      u.id as unit_id, u.unit_label,
      (select o.display_name from public.owners o
        where o.unit_id = u.id and o.ownership_end is null limit 1)
        as owner_name,
      coalesce((select sum(le.amount) from public.ledger_entries le
        where le.unit_id = u.id), 0)::numeric(12,2) as total_balance,
      coalesce(sum(o.outstanding) filter (
        where o.outstanding > 0 and current_date - o.due_date <= 0), 0)::numeric(12,2) as current_amount,
      coalesce(sum(o.outstanding) filter (
        where o.outstanding > 0 and current_date - o.due_date between 1 and 30), 0)::numeric(12,2) as days_1_30,
      coalesce(sum(o.outstanding) filter (
        where o.outstanding > 0 and current_date - o.due_date between 31 and 60), 0)::numeric(12,2) as days_31_60,
      coalesce(sum(o.outstanding) filter (
        where o.outstanding > 0 and current_date - o.due_date between 61 and 90), 0)::numeric(12,2) as days_61_90,
      coalesce(sum(o.outstanding) filter (
        where o.outstanding > 0 and current_date - o.due_date > 90), 0)::numeric(12,2) as days_over_90,
      coalesce(sum(o.outstanding) filter (where o.outstanding > 0), 0)::numeric(12,2) as total_outstanding,
      min(o.due_date) filter (where o.outstanding > 0) as oldest_due_date
    from public.units u
    left join outstanding o on o.unit_id = u.id
    where u.association_id = p_association_id
    group by u.id, u.unit_label
  )
  select jsonb_build_object(
    'total_outstanding',
      coalesce(sum(p.total_outstanding), 0),
    'units', coalesce(jsonb_agg(jsonb_build_object(
      'unit_label', p.unit_label,
      'owner_name', p.owner_name,
      'total_balance', p.total_balance,
      'current', p.current_amount,
      'days_1_30', p.days_1_30,
      'days_31_60', p.days_31_60,
      'days_61_90', p.days_61_90,
      'days_over_90', p.days_over_90,
      'total_outstanding', p.total_outstanding,
      'oldest_due_date', p.oldest_due_date
    ) order by p.unit_label) filter (where p.total_outstanding > 0), '[]'::jsonb)
  ) into v_delinquency
  from per_unit p;

  -- Roster: every unit, its current owner, and what the unit owes.
  select coalesce(jsonb_agg(r order by r.unit_label), '[]'::jsonb)
  into v_roster
  from (
    select
      u.unit_label,
      o.display_name as owner_name,
      o.email, o.phone, o.mailing_address,
      coalesce((select sum(le.amount) from public.ledger_entries le
        where le.unit_id = u.id), 0)::numeric(12,2) as balance
    from public.units u
    left join public.owners o
      on o.unit_id = u.id and o.ownership_end is null
    where u.association_id = p_association_id
  ) r;

  -- Reserve status: latest study + components + the funded picture.
  select jsonb_build_object(
    'reserve_balance', v_res_total,
    'study', (
      select jsonb_build_object(
        'study_type', s.study_type, 'study_date', s.study_date,
        'next_due_date', s.next_due_date, 'prepared_by', s.prepared_by)
      from public.reserve_studies s
      where s.association_id = p_association_id
      order by s.study_date desc, s.created_at desc limit 1),
    'components', coalesce((
      select jsonb_agg(jsonb_build_object(
        'name', c.name,
        'useful_life_years', c.useful_life_years,
        'remaining_life_years', c.remaining_life_years,
        'replacement_cost', c.replacement_cost,
        'required_balance', c.required_balance
      ) order by c.name)
      from public.reserve_components c
      where c.study_id = (
        select s.id from public.reserve_studies s
        where s.association_id = p_association_id
        order by s.study_date desc, s.created_at desc limit 1)
    ), '[]'::jsonb),
    'required_total', (
      select coalesce(sum(c.required_balance), 0)
      from public.reserve_components c
      where c.study_id = (
        select s.id from public.reserve_studies s
        where s.association_id = p_association_id
        order by s.study_date desc, s.created_at desc limit 1)),
    'percent_funded', case
      when not exists (select 1 from public.reserve_studies s
          where s.association_id = p_association_id) or (select coalesce(sum(c.required_balance), 0)
          from public.reserve_components c
          where c.study_id = (
            select s.id from public.reserve_studies s
            where s.association_id = p_association_id
            order by s.study_date desc, s.created_at desc limit 1)) = 0 then null
      else round(v_res_total * 100 / (select coalesce(sum(c.required_balance), 0)
          from public.reserve_components c
          where c.study_id = (
            select s.id from public.reserve_studies s
            where s.association_id = p_association_id
            order by s.study_date desc, s.created_at desc limit 1)), 2) end,
    'shortfall', case
      when not exists (select 1 from public.reserve_studies s
          where s.association_id = p_association_id) then null
      else greatest((select coalesce(sum(c.required_balance), 0)
          from public.reserve_components c
          where c.study_id = (
            select s.id from public.reserve_studies s
            where s.association_id = p_association_id
            order by s.study_date desc, s.created_at desc limit 1)) - v_res_total, 0)::numeric(12,2) end,
    'underfunded', case
      when not exists (select 1 from public.reserve_studies s
          where s.association_id = p_association_id) or (select coalesce(sum(c.required_balance), 0)
          from public.reserve_components c
          where c.study_id = (
            select s.id from public.reserve_studies s
            where s.association_id = p_association_id
            order by s.study_date desc, s.created_at desc limit 1)) = 0 then null
      else v_res_total < (select coalesce(sum(c.required_balance), 0)
          from public.reserve_components c
          where c.study_id = (
            select s.id from public.reserve_studies s
            where s.association_id = p_association_id
            order by s.study_date desc, s.created_at desc limit 1)) end
  ) into v_reserve;

  -- Transfers out of reserve in the period — flagged, always.
  select coalesce(jsonb_agg(jsonb_build_object(
      'transfer_id', t.id,
      'from_fund', ff.name, 'to_fund', tf.name,
      'amount', t.amount, 'memo', t.memo,
      'created_at', t.created_at
    ) order by t.created_at), '[]'::jsonb)
  into v_transfers
  from public.fund_transfers t
  join public.funds ff on ff.id = t.from_fund_id
  join public.funds tf on tf.id = t.to_fund_id
  where t.association_id = p_association_id and t.out_of_reserve
    and (p_from is null or t.created_at::date >= p_from)
    and (p_to is null or t.created_at::date <= p_to);

  -- Bank picture: unmatched items + the latest runs.
  select jsonb_build_object(
    'unmatched_lines', coalesce((
      select jsonb_agg(jsonb_build_object(
        'line_id', bl.id, 'posted_date', bl.posted_date,
        'description', bl.description, 'amount', bl.amount)
        order by bl.posted_date)
      from public.bank_statement_lines bl
      where bl.association_id = p_association_id
        and bl.status = 'unmatched'), '[]'::jsonb),
    'latest_bank_run', (
      select jsonb_build_object(
        'status', br.status, 'created_at', br.created_at,
        'lines_unmatched', br.lines_unmatched)
      from public.bank_reconciliation_runs br
      where br.association_id = p_association_id
      order by br.created_at desc limit 1),
    'latest_stripe_reconciliation', (
      select jsonb_build_object(
        'status', rr.status, 'created_at', rr.created_at,
        'mirror_total', rr.mirror_total, 'ledger_total', rr.ledger_total,
        'difference', rr.difference)
      from public.reconciliation_runs rr
      where rr.association_id = p_association_id
      order by rr.created_at desc limit 1),
    'latest_balance_verification', (
      select jsonb_build_object(
        'status', bv.status, 'created_at', bv.created_at,
        'funds_checked', bv.funds_checked,
        'funds_mismatched', bv.funds_mismatched)
      from public.balance_verification_runs bv
      where bv.association_id = p_association_id
      order by bv.created_at desc limit 1)
  ) into v_bank;

  if p_kind = 'handover_packet' then
    select jsonb_build_object(
      'board', coalesce((
        select jsonb_agg(jsonb_build_object(
          'name', pr.full_name, 'email', pr.email, 'role', m.role,
          'is_primary_contact', m.is_primary_contact)
          order by m.role)
        from public.memberships m
        join public.profiles pr on pr.id = m.user_id
        where m.association_id = p_association_id
          and public.is_board_role(m.role)), '[]'::jsonb),
      'stripe', jsonb_build_object(
        'connected', v_assoc.stripe_connect_account_id is not null,
        'onboarding_status', v_assoc.stripe_onboarding_status,
        'cards_enabled', v_assoc.cards_enabled),
      'subscription_status', v_assoc.subscription_status,
      'active_autopay_enrollments', (
        select count(*) from public.autopay_enrollments
        where association_id = p_association_id and status = 'active'),
      'documents_on_file', (
        select count(*) from public.documents
        where association_id = p_association_id),
      'checklist', jsonb_build_array(
        'Bank account and Stripe payout access (held by the association, never by DuesLedger)',
        'This packet: balances, roster, reserve status, and open items as of the generation date',
        'The full data export (Phase 5) for the machine-readable books',
        'Insurance policy, declaration, and bylaws — in the document vault',
        'Reserve study and inspection reports — in the document vault',
        'State annual report and registered agent details',
        'Open items: unmatched bank lines and delinquency list in this packet'
      )
    ) into v_handover;
  end if;

  v_snapshot := jsonb_build_object(
    'kind', p_kind,
    'generated_at', now(),
    'period', jsonb_build_object('from', p_from, 'to', p_to),
    'association', jsonb_build_object(
      'legal_name', v_assoc.legal_name,
      'display_name', v_assoc.display_name,
      'association_type', v_assoc.association_type,
      'address_line', v_assoc.address_line,
      'city', v_assoc.city, 'state', v_assoc.state, 'zip', v_assoc.zip,
      'unit_count', v_assoc.unit_count),
    'fund_balances', v_funds,
    'fund_totals', jsonb_build_object(
      'operating', v_op_total, 'reserve', v_res_total,
      'all', v_op_total + v_res_total),
    'ledger_summary', jsonb_build_object(
      'period', v_ledger_period, 'all_time', v_ledger_all),
    'budget_vs_actual', v_budget,
    'delinquency', v_delinquency,
    'roster', v_roster,
    'reserve', v_reserve,
    'transfers_out_of_reserve', v_transfers,
    'bank', v_bank,
    'handover', v_handover
  );

  insert into public.treasurer_packets (
    association_id, kind, period_from, period_to, snapshot,
    generated_by_user_id
  ) values (
    p_association_id, p_kind, p_from, p_to, v_snapshot, v_user
  )
  returning id into v_packet_id;

  perform public.log_audit(
    p_association_id, 'treasurer_packet_generated', 'treasurer_packet',
    v_packet_id, jsonb_build_object('kind', p_kind));

  return jsonb_build_object(
    'packet_id', v_packet_id,
    'kind', p_kind,
    'operating', v_op_total,
    'reserve', v_res_total,
    'percent_funded', v_reserve -> 'percent_funded',
    'delinquent_units',
      jsonb_array_length(v_delinquency -> 'units')
  );
end;
$$;
