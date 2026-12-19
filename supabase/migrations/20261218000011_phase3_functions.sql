-- DuesLedger — Migration 11: the Phase 3 machinery (BUILD_ORDER Phase 3;
-- DATA_MODEL §§8, 9, 14, 15).
--
-- * post_fund_transfer      — the only path that moves money between
--                             funds: board-approved, balance-checked,
--                             ledgered as a pair of 'transfer' entries,
--                             reserve-out transfers flagged.
-- * refresh_fund_balance_cache / run_balance_verification — the cache
--                             is a mirror; verification recomputes every
--                             fund from the ledger two ways and reports
--                             any cache row that disagrees (BUILD_ORDER
--                             Phase 3 exit check: deliberately corrupted
--                             cached balances are detected and reported).
-- * import_bank_lines / auto_match_bank_lines / match_bank_line /
--   unmatch_bank_line / ignore_bank_line / run_bank_reconciliation —
--                             the bank's story, matched against the
--                             books; unmatched items are stored, loud,
--                             and land in the treasurer packet.
-- * generate_treasurer_packet — assembles the frozen snapshot from the
--                             live books in one call.

-- ---------------------------------------------------------------------------
-- Internal helper: audit log (DATA_MODEL §15). Definer-only; the
-- audit_log table has no API write path.
-- ---------------------------------------------------------------------------

create or replace function public.log_audit(
  p_association_id uuid,
  p_action text,
  p_entity_type text,
  p_entity_id uuid default null,
  p_details jsonb default '{}'::jsonb
)
returns void
language plpgsql
security definer
set search_path = public
as $$
begin
  insert into public.audit_log (
    association_id, actor_user_id, action, entity_type, entity_id, details
  ) values (
    p_association_id, auth.uid(), p_action, p_entity_type, p_entity_id,
    coalesce(p_details, '{}'::jsonb)
  );
end;
$$;

revoke execute on function
  public.log_audit(uuid, text, text, uuid, jsonb) from public;

-- A fund's ledger balance, computed directly from entries. Used by the
-- definer functions below instead of the security-invoker views, so the
-- numbers are the books themselves, not a caller's RLS-filtered slice.
create or replace function public.fund_ledger_balance(p_fund_id uuid)
returns numeric
language sql
stable
security definer
set search_path = public
as $$
  select coalesce(sum(amount), 0)::numeric(12,2)
  from public.ledger_entries
  where fund_id = p_fund_id;
$$;

revoke execute on function public.fund_ledger_balance(uuid) from public;

-- ---------------------------------------------------------------------------
-- post_fund_transfer — board only. Both funds must belong to the
-- association; the source fund must actually hold the money (a transfer
-- cannot invent a balance); the pair of entries is written in the same
-- transaction as the approval row, so there is no state where the
-- approval exists without the movement or vice versa.
-- ---------------------------------------------------------------------------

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

  v_balance := public.fund_ledger_balance(p_from_fund_id);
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
    'from_balance', public.fund_ledger_balance(p_from_fund_id),
    'to_balance', public.fund_ledger_balance(p_to_fund_id)
  );
end;
$$;

-- ---------------------------------------------------------------------------
-- refresh_fund_balance_cache — recomputes every fund's cache row from
-- the ledger. Bookkeeper or board. This is the ONLY writer of the
-- cache; nothing else in the product writes cached balances.
-- ---------------------------------------------------------------------------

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
    values (v_fund.id, p_association_id, public.fund_ledger_balance(v_fund.id), now())
    on conflict (fund_id) do update
      set cached_balance = excluded.cached_balance,
          refreshed_at = excluded.refreshed_at;
    v_count := v_count + 1;
  end loop;

  return jsonb_build_object('funds_refreshed', v_count);
end;
$$;

-- ---------------------------------------------------------------------------
-- run_balance_verification — recomputes each fund's balance from the
-- ledger entry-by-entry-type (an independent aggregation path from the
-- plain sum) and compares it to the cache. Any fund whose cache row is
-- missing or disagrees is named in the stored run with both numbers.
-- The ledger always wins; this function never "fixes" anything.
-- ---------------------------------------------------------------------------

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
    v_direct := public.fund_ledger_balance(v_fund.id);

    select
      coalesce(jsonb_object_agg(t.entry_type, t.total), '{}'::jsonb),
      coalesce(sum(t.total), 0)
    into v_by_type, v_by_type_total
    from (
      select entry_type::text as entry_type, sum(amount)::numeric(12,2) as total
      from public.ledger_entries
      where fund_id = v_fund.id
      group by entry_type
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

  -- Association identity: the funds together must account for every
  -- ledger entry the association has. (The scope trigger makes a stray
  -- entry impossible; the identity is computed and reported anyway.)
  select coalesce(sum(amount), 0) into v_all_entries
  from public.ledger_entries where association_id = p_association_id;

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

-- ---------------------------------------------------------------------------
-- import_bank_lines — board only. Lines arrive as a jsonb array:
--   [{"posted_date":"2026-01-05","description":"STRIPE PAYOUT",
--     "amount":250.00,"external_ref":"..."}, ...]
-- All-or-nothing: one malformed line refuses the whole import, like
-- the roster gate — a half-imported statement is worse than none.
-- ---------------------------------------------------------------------------

create or replace function public.import_bank_lines(
  p_association_id uuid,
  p_file_name text,
  p_lines jsonb
)
returns jsonb
language plpgsql
security definer
set search_path = public
as $$
declare
  v_user uuid := auth.uid();
  v_batch_id uuid;
  v_line jsonb;
  v_date date;
  v_amount numeric(12,2);
  v_count int := 0;
  v_in numeric(12,2) := 0;
  v_out numeric(12,2) := 0;
begin
  perform public.assert_board_member(p_association_id);

  if p_lines is null or jsonb_typeof(p_lines) <> 'array'
     or jsonb_array_length(p_lines) = 0 then
    raise exception 'no statement lines to import'
      using errcode = 'check_violation';
  end if;

  insert into public.bank_import_batches (
    association_id, source, file_name, imported_by_user_id
  ) values (
    p_association_id, 'csv_import', p_file_name, v_user
  )
  returning id into v_batch_id;

  for v_line in select * from jsonb_array_elements(p_lines) loop
    begin
      v_date := (v_line ->> 'posted_date')::date;
      v_amount := (v_line ->> 'amount')::numeric(12,2);
    exception when others then
      raise exception 'statement line % has an unreadable date or amount: %',
        v_count + 1, v_line using errcode = 'check_violation';
    end;

    if v_amount = 0 then
      raise exception 'statement line % has a zero amount', v_count + 1
        using errcode = 'check_violation';
    end if;
    if coalesce(trim(v_line ->> 'description'), '') = '' then
      raise exception 'statement line % has no description', v_count + 1
        using errcode = 'check_violation';
    end if;

    insert into public.bank_statement_lines (
      association_id, import_batch_id, posted_date, description, amount,
      external_ref
    ) values (
      p_association_id, v_batch_id, v_date,
      trim(v_line ->> 'description'), v_amount,
      nullif(v_line ->> 'external_ref', '')
    );

    v_count := v_count + 1;
    if v_amount > 0 then
      v_in := v_in + v_amount;
    else
      v_out := v_out + v_amount;
    end if;
  end loop;

  update public.bank_import_batches
  set line_count = v_count, total_in = v_in, total_out = v_out
  where id = v_batch_id;

  perform public.log_audit(
    p_association_id, 'bank_lines_imported', 'bank_import_batch',
    v_batch_id,
    jsonb_build_object('lines', v_count, 'total_in', v_in,
                       'total_out', v_out, 'file_name', p_file_name));

  return jsonb_build_object(
    'batch_id', v_batch_id, 'lines_imported', v_count,
    'total_in', v_in, 'total_out', v_out);
end;
$$;

-- ---------------------------------------------------------------------------
-- auto_match_bank_lines — deterministic matching, no guessing:
-- * money IN  matches a succeeded payment whose dues portion equals the
--   line amount and whose receipt date is within [-1, +7] days of the
--   statement date (payouts land after the payment succeeds);
-- * money OUT matches an expense ledger entry of the same amount whose
--   entry date is within ±5 days.
-- A line with zero or 2+ candidates stays unmatched — ambiguity is the
-- board's to resolve by hand, never the algorithm's to gamble on.
-- ---------------------------------------------------------------------------

create or replace function public.auto_match_bank_lines(
  p_association_id uuid
)
returns jsonb
language plpgsql
security definer
set search_path = public
as $$
declare
  v_user uuid := auth.uid();
  v_line record;
  v_candidates int;
  v_payment_id uuid;
  v_entry_id uuid;
  v_matched int := 0;
  v_ambiguous int := 0;
begin
  perform public.assert_board_member(p_association_id);

  for v_line in
    select * from public.bank_statement_lines
    where association_id = p_association_id and status = 'unmatched'
    order by posted_date, created_at
  loop
    v_payment_id := null;
    v_entry_id := null;

    if v_line.amount > 0 then
      select count(*), (array_agg(p.id))[1] into v_candidates, v_payment_id
      from public.payments p
      where p.association_id = p_association_id
        and p.status = 'succeeded'
        and p.posted_at is not null
        and (p.amount - p.processing_fee) = v_line.amount
        and coalesce(p.received_at, p.created_at)::date
          between v_line.posted_date - 7 and v_line.posted_date + 1
        and not exists (
          select 1 from public.bank_statement_lines bl
          where bl.matched_payment_id = p.id);
    else
      select count(*), (array_agg(le.id))[1] into v_candidates, v_entry_id
      from public.ledger_entries le
      where le.association_id = p_association_id
        and le.entry_type = 'expense'
        and le.amount = v_line.amount
        and le.created_at::date
          between v_line.posted_date - 5 and v_line.posted_date + 5
        and not exists (
          select 1 from public.bank_statement_lines bl
          where bl.matched_ledger_entry_id = le.id);
    end if;

    if v_candidates = 1 then
      update public.bank_statement_lines
      set status = 'matched', match_method = 'auto',
          matched_payment_id = v_payment_id,
          matched_ledger_entry_id = v_entry_id,
          matched_by_user_id = v_user, matched_at = now()
      where id = v_line.id;
      v_matched := v_matched + 1;
    elsif v_candidates > 1 then
      v_ambiguous := v_ambiguous + 1;
    end if;
  end loop;

  perform public.log_audit(
    p_association_id, 'bank_lines_auto_matched', 'bank_statement_line',
    null,
    jsonb_build_object('matched', v_matched, 'ambiguous', v_ambiguous));

  return jsonb_build_object(
    'matched', v_matched, 'ambiguous_left_unmatched', v_ambiguous);
end;
$$;

-- ---------------------------------------------------------------------------
-- match / unmatch / ignore — the board's manual reconciliation acts.
-- ---------------------------------------------------------------------------

create or replace function public.match_bank_line(
  p_line_id uuid,
  p_payment_id uuid default null,
  p_ledger_entry_id uuid default null
)
returns jsonb
language plpgsql
security definer
set search_path = public
as $$
declare
  v_user uuid := auth.uid();
  v_line public.bank_statement_lines%rowtype;
begin
  select * into v_line from public.bank_statement_lines where id = p_line_id;
  if not found then
    raise exception 'statement line not found' using errcode = 'no_data_found';
  end if;

  perform public.assert_board_member(v_line.association_id);

  if v_line.status <> 'unmatched' then
    raise exception 'only an unmatched line can be matched (this one is %)',
      v_line.status using errcode = 'check_violation';
  end if;
  if (p_payment_id is null) = (p_ledger_entry_id is null) then
    raise exception 'match the line to exactly one payment or one ledger entry'
      using errcode = 'check_violation';
  end if;

  if p_payment_id is not null and not exists (
    select 1 from public.payments p
    where p.id = p_payment_id
      and p.association_id = v_line.association_id
      and p.status = 'succeeded'
  ) then
    raise exception 'the payment must be a succeeded payment of this association'
      using errcode = 'check_violation';
  end if;

  if p_ledger_entry_id is not null and not exists (
    select 1 from public.ledger_entries le
    where le.id = p_ledger_entry_id
      and le.association_id = v_line.association_id
  ) then
    raise exception 'the ledger entry must belong to this association'
      using errcode = 'check_violation';
  end if;

  update public.bank_statement_lines
  set status = 'matched', match_method = 'manual',
      matched_payment_id = p_payment_id,
      matched_ledger_entry_id = p_ledger_entry_id,
      matched_by_user_id = v_user, matched_at = now()
  where id = p_line_id;

  perform public.log_audit(
    v_line.association_id, 'bank_line_matched', 'bank_statement_line',
    p_line_id,
    jsonb_build_object('payment_id', p_payment_id,
                       'ledger_entry_id', p_ledger_entry_id));

  return jsonb_build_object('matched', true, 'line_id', p_line_id);
end;
$$;

create or replace function public.unmatch_bank_line(p_line_id uuid)
returns jsonb
language plpgsql
security definer
set search_path = public
as $$
declare
  v_line public.bank_statement_lines%rowtype;
begin
  select * into v_line from public.bank_statement_lines where id = p_line_id;
  if not found then
    raise exception 'statement line not found' using errcode = 'no_data_found';
  end if;

  perform public.assert_board_member(v_line.association_id);

  if v_line.status <> 'matched' then
    raise exception 'only a matched line can be unmatched (this one is %)',
      v_line.status using errcode = 'check_violation';
  end if;

  update public.bank_statement_lines
  set status = 'unmatched', match_method = null,
      matched_payment_id = null, matched_ledger_entry_id = null,
      matched_by_user_id = null, matched_at = null
  where id = p_line_id;

  perform public.log_audit(
    v_line.association_id, 'bank_line_unmatched', 'bank_statement_line',
    p_line_id, '{}'::jsonb);

  return jsonb_build_object('unmatched', true, 'line_id', p_line_id);
end;
$$;

create or replace function public.ignore_bank_line(
  p_line_id uuid,
  p_note text default null
)
returns jsonb
language plpgsql
security definer
set search_path = public
as $$
declare
  v_line public.bank_statement_lines%rowtype;
begin
  select * into v_line from public.bank_statement_lines where id = p_line_id;
  if not found then
    raise exception 'statement line not found' using errcode = 'no_data_found';
  end if;

  perform public.assert_board_member(v_line.association_id);

  if v_line.status <> 'unmatched' then
    raise exception 'only an unmatched line can be set aside (this one is %)',
      v_line.status using errcode = 'check_violation';
  end if;

  update public.bank_statement_lines
  set status = 'ignored', note = p_note
  where id = p_line_id;

  perform public.log_audit(
    v_line.association_id, 'bank_line_ignored', 'bank_statement_line',
    p_line_id, jsonb_build_object('note', p_note));

  return jsonb_build_object('ignored', true, 'line_id', p_line_id);
end;
$$;

-- ---------------------------------------------------------------------------
-- run_bank_reconciliation — the bank's story vs. the books, over a
-- statement period. Status is 'matched' only when NOTHING is left
-- hanging: no unmatched (non-ignored) statement lines in the period,
-- and no payment/expense ledger entries in the period that no
-- statement line claims. Both sides' leftovers are listed in the
-- stored run — surfacing them is the point (BUILD_ORDER Phase 3).
-- ---------------------------------------------------------------------------

create or replace function public.run_bank_reconciliation(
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
  v_in numeric(12,2);
  v_out numeric(12,2);
  v_total int;
  v_matched int;
  v_ignored int;
  v_unmatched int;
  v_unmatched_lines jsonb;
  v_unclaimed jsonb;
  v_status reconciliation_status;
  v_run_id uuid;
begin
  perform public.assert_bookkeeper(p_association_id);

  select
    coalesce(sum(amount) filter (where amount > 0), 0),
    coalesce(sum(amount) filter (where amount < 0), 0),
    count(*),
    count(*) filter (where status = 'matched'),
    count(*) filter (where status = 'ignored'),
    count(*) filter (where status = 'unmatched')
  into v_in, v_out, v_total, v_matched, v_ignored, v_unmatched
  from public.bank_statement_lines
  where association_id = p_association_id
    and (p_from is null or posted_date >= p_from)
    and (p_to is null or posted_date <= p_to);

  select coalesce(jsonb_agg(jsonb_build_object(
      'line_id', id, 'posted_date', posted_date,
      'description', description, 'amount', amount)), '[]'::jsonb)
  into v_unmatched_lines
  from public.bank_statement_lines
  where association_id = p_association_id and status = 'unmatched'
    and (p_from is null or posted_date >= p_from)
    and (p_to is null or posted_date <= p_to);

  -- Ledger money movements in the period that no statement line
  -- claims: payment postings (by their payment) and expenses (directly).
  select coalesce(jsonb_agg(x.item), '[]'::jsonb)
  into v_unclaimed
  from (
    select jsonb_build_object(
      'kind', 'payment', 'payment_id', p.id,
      'amount', p.amount - p.processing_fee,
      'date', coalesce(p.received_at, p.created_at)::date) as item
    from public.payments p
    where p.association_id = p_association_id
      and p.status = 'succeeded' and p.posted_at is not null
      and (p_from is null or coalesce(p.received_at, p.created_at)::date >= p_from)
      and (p_to is null or coalesce(p.received_at, p.created_at)::date <= p_to)
      and not exists (
        select 1 from public.bank_statement_lines bl
        where bl.matched_payment_id = p.id)
    union all
    select jsonb_build_object(
      'kind', 'expense', 'entry_id', le.id,
      'amount', le.amount, 'date', le.created_at::date,
      'memo', le.memo) as item
    from public.ledger_entries le
    where le.association_id = p_association_id
      and le.entry_type = 'expense'
      and (p_from is null or le.created_at::date >= p_from)
      and (p_to is null or le.created_at::date <= p_to)
      and not exists (
        select 1 from public.bank_statement_lines bl
        where bl.matched_ledger_entry_id = le.id)
  ) x;

  v_status := case
    when v_unmatched = 0 and jsonb_array_length(v_unclaimed) = 0
    then 'matched'::reconciliation_status
    else 'mismatch'::reconciliation_status
  end;

  insert into public.bank_reconciliation_runs (
    association_id, period_from, period_to, statement_in, statement_out,
    lines_total, lines_matched, lines_ignored, lines_unmatched,
    status, details, created_by_user_id
  ) values (
    p_association_id, p_from, p_to, v_in, v_out,
    v_total, v_matched, v_ignored, v_unmatched,
    v_status,
    jsonb_build_object(
      'unmatched_lines', v_unmatched_lines,
      'unclaimed_ledger_items', v_unclaimed),
    v_user
  )
  returning id into v_run_id;

  perform public.log_audit(
    p_association_id, 'bank_reconciliation', 'bank_reconciliation_run',
    v_run_id,
    jsonb_build_object('status', v_status, 'lines_unmatched', v_unmatched,
                       'unclaimed_items', jsonb_array_length(v_unclaimed)));

  return jsonb_build_object(
    'run_id', v_run_id,
    'status', v_status,
    'statement_in', v_in,
    'statement_out', v_out,
    'lines_total', v_total,
    'lines_matched', v_matched,
    'lines_ignored', v_ignored,
    'lines_unmatched', v_unmatched,
    'unmatched_lines', v_unmatched_lines,
    'unclaimed_ledger_items', v_unclaimed
  );
end;
$$;

-- ---------------------------------------------------------------------------
-- generate_treasurer_packet — one call assembles the whole picture
-- from the live books and freezes it. Sections (BUILD_ORDER Phase 3):
-- fund balances, ledger summary, budget vs. actual, delinquency
-- ageing, roster, reserve status, transfers out of reserve, unmatched
-- bank items; the handover kind adds board roster + connection status
-- + a handover checklist. Balances are summed from the ledger here —
-- never read from the cache.
-- ---------------------------------------------------------------------------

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
    'percent_funded', (
      select rs.percent_funded from public.association_reserve_status rs
      where rs.association_id = p_association_id),
    'shortfall', (
      select rs.shortfall from public.association_reserve_status rs
      where rs.association_id = p_association_id),
    'underfunded', (
      select rs.underfunded from public.association_reserve_status rs
      where rs.association_id = p_association_id)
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

-- ---------------------------------------------------------------------------
-- Grants: the board/bookkeeper RPCs are API-callable; the helpers are
-- not. Table writes stay RPC-only (migration 12 sets the policies).
-- ---------------------------------------------------------------------------

grant execute on function public.post_fund_transfer(uuid, uuid, uuid, numeric, text)
  to authenticated;
grant execute on function public.refresh_fund_balance_cache(uuid)
  to authenticated;
grant execute on function public.run_balance_verification(uuid)
  to authenticated;
grant execute on function public.import_bank_lines(uuid, text, jsonb)
  to authenticated;
grant execute on function public.auto_match_bank_lines(uuid)
  to authenticated;
grant execute on function public.match_bank_line(uuid, uuid, uuid)
  to authenticated;
grant execute on function public.unmatch_bank_line(uuid) to authenticated;
grant execute on function public.ignore_bank_line(uuid, text)
  to authenticated;
grant execute on function public.run_bank_reconciliation(uuid, date, date)
  to authenticated;
grant execute on function
  public.generate_treasurer_packet(uuid, treasurer_packet_kind, date, date)
  to authenticated;
