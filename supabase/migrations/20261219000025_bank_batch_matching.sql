-- ---------------------------------------------------------------------------
-- Migration 25 — bank batch matching (Phase 3 follow-on).
--
-- The problem: a statement line could name exactly ONE payment or ONE
-- ledger entry (matched_payment_id / matched_ledger_entry_id on the
-- line itself). Real bank statements bundle: one $2,500 deposit line
-- that is really ten $250 checks could never be matched, so it sat
-- "unexplained" forever and every reconciliation flagged it.
--
-- The fix: matches become rows of their own.
--   * bank_statement_line_matches — one row per (line, record) pair.
--     A line can match MANY records; a record can be claimed by at
--     most ONE line (unique partial indexes — the same dollar still
--     cannot reconcile twice).
--   * Match state is DERIVED, never stored: a line is "matched" when
--     the sum of its matched records equals the line amount,
--     "partly_matched" when the sum is non-zero but short (or over),
--     "unmatched" when it has no matches, and "ignored" while the
--     board has it set aside (the one state that stays a stored flag,
--     on the line's status column, exactly as before).
--   * A record's matched amount keeps the old conventions: a payment
--     counts at (amount - processing_fee) — the cash that actually
--     landed — and a ledger entry counts at its signed amount
--     (expenses are negative, like money-out lines).
--   * Direction is enforced at match time, the way auto-match always
--     did it: payments land on money-in lines, expenses on money-out
--     lines. A wrong-direction match could never sum to the line
--     amount, so it is refused instead of stored.
--
-- Legacy columns: bank_statement_lines.matched_payment_id /
-- matched_ledger_entry_id / match_method / matched_by_user_id /
-- matched_at are NO LONGER WRITTEN by any function after this
-- migration. Every existing 1:1 match is converted to a matches row
-- by backfill_bank_line_matches() below, the columns are then cleared
-- (and the two 1:1 unique indexes dropped), and every reader — the
-- bank page, auto-match, reconciliation, the treasurer packet — reads
-- the matches table or the derived state. The columns stay in the
-- table for history; nothing reads them.
-- ---------------------------------------------------------------------------

-- ---------------------------------------------------------------------------
-- The matches table
-- ---------------------------------------------------------------------------

create table public.bank_statement_line_matches (
  id uuid primary key default gen_random_uuid(),
  association_id uuid not null references public.associations (id) on delete cascade,
  statement_line_id uuid not null references public.bank_statement_lines (id) on delete cascade,
  payment_id uuid references public.payments (id) on delete cascade,
  ledger_entry_id uuid references public.ledger_entries (id) on delete cascade,
  match_method public.bank_match_method not null default 'manual',
  matched_by_user_id uuid references public.profiles (id) on delete set null,
  created_at timestamptz not null default now(),
  check (num_nonnulls(payment_id, ledger_entry_id) = 1)
);

create index bank_line_matches_association_idx
  on public.bank_statement_line_matches (association_id);
create index bank_line_matches_line_idx
  on public.bank_statement_line_matches (statement_line_id);

-- A record can be claimed by at most one statement line.
create unique index bank_line_matches_one_line_per_payment
  on public.bank_statement_line_matches (payment_id)
  where payment_id is not null;
create unique index bank_line_matches_one_line_per_entry
  on public.bank_statement_line_matches (ledger_entry_id)
  where ledger_entry_id is not null;
-- And a line cannot claim the same record twice.
create unique index bank_line_matches_one_per_line_payment
  on public.bank_statement_line_matches (statement_line_id, payment_id)
  where payment_id is not null;
create unique index bank_line_matches_one_per_line_entry
  on public.bank_statement_line_matches (statement_line_id, ledger_entry_id)
  where ledger_entry_id is not null;

-- RLS: same posture as the other bank tables (migration 12) —
-- bookkeeper reads; writes only via the definer RPCs below.
alter table public.bank_statement_line_matches enable row level security;

create policy bank_line_matches_select on public.bank_statement_line_matches
  for select to authenticated
  using (public.is_association_bookkeeper(association_id));

revoke all on public.bank_statement_line_matches from anon, authenticated;
grant select on public.bank_statement_line_matches to authenticated;
grant all on public.bank_statement_line_matches to service_role;

-- ---------------------------------------------------------------------------
-- Derived match state: one definition, used by every reader.
-- ---------------------------------------------------------------------------

create or replace function public.bank_line_matched_amount(p_line_id uuid)
returns numeric
language sql
stable
set search_path = public
as $$
  select coalesce(sum(
    case when m.payment_id is not null
         then p.amount - p.processing_fee
         else le.amount
    end), 0)
  from public.bank_statement_line_matches m
  left join public.payments p on p.id = m.payment_id
  left join public.ledger_entries le on le.id = m.ledger_entry_id
  where m.statement_line_id = p_line_id;
$$;

create or replace function public.bank_line_match_state(p_line_id uuid)
returns text
language plpgsql
stable
set search_path = public
as $$
declare
  v_line public.bank_statement_lines%rowtype;
  v_matched numeric;
begin
  select * into v_line from public.bank_statement_lines where id = p_line_id;
  if not found then
    return null;
  end if;
  if v_line.status = 'ignored' then
    return 'ignored';
  end if;
  v_matched := public.bank_line_matched_amount(p_line_id);
  if v_matched = v_line.amount then
    return 'matched';
  end if;
  if v_matched <> 0 then
    return 'partly_matched';
  end if;
  return 'unmatched';
end;
$$;

-- The same derivation as a view for screens and reports: one row per
-- statement line with its matched total and state. security_invoker,
-- so the bank tables' bookkeeper-only RLS does the gating.
create view public.bank_statement_line_states
with (security_invoker = true) as
select
  l.id as line_id,
  l.association_id,
  coalesce(sum(
    case when m.payment_id is not null
         then p.amount - p.processing_fee
         else le.amount
    end), 0) as matched_amount,
  count(m.id) as match_count,
  case
    when l.status = 'ignored' then 'ignored'
    when coalesce(sum(
      case when m.payment_id is not null
           then p.amount - p.processing_fee
           else le.amount
      end), 0) = l.amount then 'matched'
    when coalesce(sum(
      case when m.payment_id is not null
           then p.amount - p.processing_fee
           else le.amount
      end), 0) <> 0 then 'partly_matched'
    else 'unmatched'
  end as match_state
from public.bank_statement_lines l
left join public.bank_statement_line_matches m
  on m.statement_line_id = l.id
left join public.payments p on p.id = m.payment_id
left join public.ledger_entries le on le.id = m.ledger_entry_id
group by l.id, l.association_id, l.status, l.amount;

grant select on public.bank_statement_line_states to authenticated;

-- ---------------------------------------------------------------------------
-- Backfill: convert every legacy 1:1 match (stored on the line) into a
-- matches row. Idempotent — a line that already has match rows is
-- skipped — so it can be re-run safely (the Phase 3 suite re-runs it
-- against a planted legacy match to prove the conversion).
-- ---------------------------------------------------------------------------

create or replace function public.backfill_bank_line_matches()
returns int
language plpgsql
security definer
set search_path = public
as $$
declare
  v_count int;
begin
  insert into public.bank_statement_line_matches (
    association_id, statement_line_id, payment_id, ledger_entry_id,
    match_method, matched_by_user_id, created_at
  )
  select
    l.association_id, l.id, l.matched_payment_id,
    l.matched_ledger_entry_id, coalesce(l.match_method, 'manual'),
    l.matched_by_user_id, coalesce(l.matched_at, l.created_at)
  from public.bank_statement_lines l
  where (l.matched_payment_id is not null
         or l.matched_ledger_entry_id is not null)
    and not exists (
      select 1 from public.bank_statement_line_matches m
      where m.statement_line_id = l.id);
  get diagnostics v_count = row_count;
  return v_count;
end;
$$;

revoke execute on function public.backfill_bank_line_matches() from public;
grant execute on function public.backfill_bank_line_matches() to service_role;

select public.backfill_bank_line_matches();

-- The matches table is the only match record now: clear the legacy
-- columns and drop the 1:1 indexes that guarded them. (Lines that
-- were 'matched' go back to the plain 'unmatched' flag — their real
-- state is derived from the matches table from here on.)
update public.bank_statement_lines
set status = 'unmatched',
    match_method = null,
    matched_payment_id = null,
    matched_ledger_entry_id = null,
    matched_by_user_id = null,
    matched_at = null
where matched_payment_id is not null
   or matched_ledger_entry_id is not null;

drop index if exists public.bank_lines_one_match_per_payment;
drop index if exists public.bank_lines_one_match_per_entry;

-- ---------------------------------------------------------------------------
-- auto_match_bank_lines — same deterministic rules as migration 11
-- (exact amount, receipt-date window, ambiguity left for the board),
-- now writing match rows and respecting matches already made by hand.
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
    select * from public.bank_statement_lines l
    where l.association_id = p_association_id and l.status = 'unmatched'
      and not exists (
        select 1 from public.bank_statement_line_matches m
        where m.statement_line_id = l.id)
    order by l.posted_date, l.created_at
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
          select 1 from public.bank_statement_line_matches m
          where m.payment_id = p.id);
    else
      select count(*), (array_agg(le.id))[1] into v_candidates, v_entry_id
      from public.ledger_entries le
      where le.association_id = p_association_id
        and le.entry_type = 'expense'
        and le.amount = v_line.amount
        and le.created_at::date
          between v_line.posted_date - 5 and v_line.posted_date + 5
        and not exists (
          select 1 from public.bank_statement_line_matches m
          where m.ledger_entry_id = le.id);
    end if;

    if v_candidates = 1 then
      insert into public.bank_statement_line_matches (
        association_id, statement_line_id, payment_id, ledger_entry_id,
        match_method, matched_by_user_id
      ) values (
        p_association_id, v_line.id, v_payment_id, v_entry_id,
        'auto', v_user
      );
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
-- match_bank_line — the original single-match act, kept working with
-- the same signature: it now adds ONE match row. A line that is
-- already fully matched (or set aside) refuses, exactly as before.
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
  v_entry_amount numeric;
begin
  select * into v_line from public.bank_statement_lines where id = p_line_id;
  if not found then
    raise exception 'statement line not found' using errcode = 'no_data_found';
  end if;

  perform public.assert_board_member(v_line.association_id);

  if v_line.status = 'ignored' then
    raise exception 'only an unmatched line can be matched (this one is set aside)'
      using errcode = 'check_violation';
  end if;
  if public.bank_line_match_state(p_line_id) = 'matched' then
    raise exception 'only an unmatched line can be matched (this one is already fully matched)'
      using errcode = 'check_violation';
  end if;
  if (p_payment_id is null) = (p_ledger_entry_id is null) then
    raise exception 'match the line to exactly one payment or one ledger entry'
      using errcode = 'check_violation';
  end if;

  if p_payment_id is not null then
    if v_line.amount <= 0 then
      raise exception 'a payment can only match a money-in line'
        using errcode = 'check_violation';
    end if;
    if not exists (
      select 1 from public.payments p
      where p.id = p_payment_id
        and p.association_id = v_line.association_id
        and p.status = 'succeeded'
    ) then
      raise exception 'the payment must be a succeeded payment of this association'
        using errcode = 'check_violation';
    end if;
    if exists (
      select 1 from public.bank_statement_line_matches m
      where m.payment_id = p_payment_id
    ) then
      raise exception 'that payment is already matched to a statement line'
        using errcode = 'check_violation';
    end if;
  end if;

  if p_ledger_entry_id is not null then
    select amount into v_entry_amount
    from public.ledger_entries le
    where le.id = p_ledger_entry_id
      and le.association_id = v_line.association_id;
    if not found then
      raise exception 'the ledger entry must belong to this association'
        using errcode = 'check_violation';
    end if;
    if sign(v_entry_amount) <> sign(v_line.amount) then
      raise exception 'that ledger entry moves money the other way — it cannot match this line'
        using errcode = 'check_violation';
    end if;
    if exists (
      select 1 from public.bank_statement_line_matches m
      where m.ledger_entry_id = p_ledger_entry_id
    ) then
      raise exception 'that ledger entry is already matched to a statement line'
        using errcode = 'check_violation';
    end if;
  end if;

  insert into public.bank_statement_line_matches (
    association_id, statement_line_id, payment_id, ledger_entry_id,
    match_method, matched_by_user_id
  ) values (
    v_line.association_id, p_line_id, p_payment_id, p_ledger_entry_id,
    'manual', v_user
  );

  perform public.log_audit(
    v_line.association_id, 'bank_line_matched', 'bank_statement_line',
    p_line_id,
    jsonb_build_object('payment_id', p_payment_id,
                       'ledger_entry_id', p_ledger_entry_id));

  return jsonb_build_object('matched', true, 'line_id', p_line_id);
end;
$$;

-- ---------------------------------------------------------------------------
-- add_bank_line_matches — the batch act behind the checklist: match
-- one statement line to several payments (money-in line) or several
-- expenses (money-out line) in one save. All-or-nothing: one bad pick
-- refuses the whole save, like the statement import. Partial matches
-- are welcome — what is picked is recorded, and the line shows as
-- partly matched until the rest is explained.
-- ---------------------------------------------------------------------------

create or replace function public.add_bank_line_matches(
  p_line_id uuid,
  p_payment_ids uuid[] default '{}',
  p_ledger_entry_ids uuid[] default '{}'
)
returns jsonb
language plpgsql
security definer
set search_path = public
as $$
declare
  v_user uuid := auth.uid();
  v_line public.bank_statement_lines%rowtype;
  v_id uuid;
  v_entry record;
  v_added int := 0;
begin
  select * into v_line from public.bank_statement_lines where id = p_line_id;
  if not found then
    raise exception 'statement line not found' using errcode = 'no_data_found';
  end if;

  perform public.assert_board_member(v_line.association_id);

  if v_line.status = 'ignored' then
    raise exception 'only an unmatched line can be matched (this one is set aside)'
      using errcode = 'check_violation';
  end if;
  if public.bank_line_match_state(p_line_id) = 'matched' then
    raise exception 'this line is already fully matched'
      using errcode = 'check_violation';
  end if;

  p_payment_ids := coalesce(p_payment_ids, '{}');
  p_ledger_entry_ids := coalesce(p_ledger_entry_ids, '{}');

  if array_length(p_payment_ids, 1) is null
     and array_length(p_ledger_entry_ids, 1) is null then
    raise exception 'pick at least one payment or expense to match'
      using errcode = 'check_violation';
  end if;
  if v_line.amount > 0 and array_length(p_ledger_entry_ids, 1) is not null then
    raise exception 'a money-in line matches payments — expenses belong on money-out lines'
      using errcode = 'check_violation';
  end if;
  if v_line.amount < 0 and array_length(p_payment_ids, 1) is not null then
    raise exception 'a money-out line matches expenses — payments belong on money-in lines'
      using errcode = 'check_violation';
  end if;

  foreach v_id in array p_payment_ids loop
    if not exists (
      select 1 from public.payments p
      where p.id = v_id
        and p.association_id = v_line.association_id
        and p.status = 'succeeded'
    ) then
      raise exception 'every payment picked must be a succeeded payment of this association'
        using errcode = 'check_violation';
    end if;
    if exists (
      select 1 from public.bank_statement_line_matches m
      where m.payment_id = v_id
    ) then
      raise exception 'one of the payments picked is already matched to a statement line'
        using errcode = 'check_violation';
    end if;
  end loop;

  foreach v_id in array p_ledger_entry_ids loop
    select le.entry_type, le.amount into v_entry
    from public.ledger_entries le
    where le.id = v_id
      and le.association_id = v_line.association_id;
    if not found then
      raise exception 'every expense picked must belong to this association'
        using errcode = 'check_violation';
    end if;
    if v_entry.entry_type <> 'expense' then
      raise exception 'only expense entries can be matched to a statement line'
        using errcode = 'check_violation';
    end if;
    if exists (
      select 1 from public.bank_statement_line_matches m
      where m.ledger_entry_id = v_id
    ) then
      raise exception 'one of the expenses picked is already matched to a statement line'
        using errcode = 'check_violation';
    end if;
  end loop;

  foreach v_id in array p_payment_ids loop
    insert into public.bank_statement_line_matches (
      association_id, statement_line_id, payment_id,
      match_method, matched_by_user_id
    ) values (
      v_line.association_id, p_line_id, v_id, 'manual', v_user
    );
    v_added := v_added + 1;
  end loop;

  foreach v_id in array p_ledger_entry_ids loop
    insert into public.bank_statement_line_matches (
      association_id, statement_line_id, ledger_entry_id,
      match_method, matched_by_user_id
    ) values (
      v_line.association_id, p_line_id, v_id, 'manual', v_user
    );
    v_added := v_added + 1;
  end loop;

  perform public.log_audit(
    v_line.association_id, 'bank_line_matches_added', 'bank_statement_line',
    p_line_id,
    jsonb_build_object('added', v_added,
                       'payment_ids', to_jsonb(p_payment_ids),
                       'ledger_entry_ids', to_jsonb(p_ledger_entry_ids)));

  return jsonb_build_object(
    'added', v_added,
    'line_id', p_line_id,
    'matched_amount', public.bank_line_matched_amount(p_line_id),
    'line_amount', v_line.amount,
    'state', public.bank_line_match_state(p_line_id));
end;
$$;

-- ---------------------------------------------------------------------------
-- remove_bank_line_match — take ONE match off a line (the correction
-- path for batch matches). The line's state re-derives itself.
-- ---------------------------------------------------------------------------

create or replace function public.remove_bank_line_match(p_match_id uuid)
returns jsonb
language plpgsql
security definer
set search_path = public
as $$
declare
  v_match public.bank_statement_line_matches%rowtype;
begin
  select * into v_match
  from public.bank_statement_line_matches where id = p_match_id;
  if not found then
    raise exception 'match not found' using errcode = 'no_data_found';
  end if;

  perform public.assert_board_member(v_match.association_id);

  delete from public.bank_statement_line_matches where id = p_match_id;

  perform public.log_audit(
    v_match.association_id, 'bank_line_match_removed',
    'bank_statement_line', v_match.statement_line_id,
    jsonb_build_object('match_id', p_match_id,
                       'payment_id', v_match.payment_id,
                       'ledger_entry_id', v_match.ledger_entry_id));

  return jsonb_build_object(
    'removed', true,
    'line_id', v_match.statement_line_id,
    'matched_amount', public.bank_line_matched_amount(v_match.statement_line_id),
    'state', public.bank_line_match_state(v_match.statement_line_id));
end;
$$;

-- ---------------------------------------------------------------------------
-- unmatch_bank_line — clear every match off a line (the original
-- unmatch act, now against the matches table).
-- ---------------------------------------------------------------------------

create or replace function public.unmatch_bank_line(p_line_id uuid)
returns jsonb
language plpgsql
security definer
set search_path = public
as $$
declare
  v_line public.bank_statement_lines%rowtype;
  v_removed int;
begin
  select * into v_line from public.bank_statement_lines where id = p_line_id;
  if not found then
    raise exception 'statement line not found' using errcode = 'no_data_found';
  end if;

  perform public.assert_board_member(v_line.association_id);

  delete from public.bank_statement_line_matches
  where statement_line_id = p_line_id;
  get diagnostics v_removed = row_count;

  if v_removed = 0 then
    raise exception 'only a matched line can be unmatched (this one has no matches)'
      using errcode = 'check_violation';
  end if;

  perform public.log_audit(
    v_line.association_id, 'bank_line_unmatched', 'bank_statement_line',
    p_line_id, jsonb_build_object('matches_removed', v_removed));

  return jsonb_build_object('unmatched', true, 'line_id', p_line_id);
end;
$$;

-- ---------------------------------------------------------------------------
-- ignore_bank_line — same act as before; the guard now reads the
-- derived state (a line with matches is not "unmatched" any more).
-- ---------------------------------------------------------------------------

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

  if v_line.status = 'ignored' then
    raise exception 'only an unmatched line can be set aside (this one is already set aside)'
      using errcode = 'check_violation';
  end if;
  if exists (
    select 1 from public.bank_statement_line_matches m
    where m.statement_line_id = p_line_id
  ) then
    raise exception 'only an unmatched line can be set aside (this one has matches — remove them first)'
      using errcode = 'check_violation';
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
-- run_bank_reconciliation — same verdict rule as migration 11 (a run
-- is 'matched' only when nothing is left hanging), with the counts
-- read from the DERIVED state: fully matched lines count as matched;
-- partly matched lines count as unexplained and are named in the
-- run, with how much of them is still unexplained. Unclaimed ledger
-- items are payments/expenses no match row claims.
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
    count(*) filter (
      where public.bank_line_match_state(id) = 'matched'),
    count(*) filter (where status = 'ignored'),
    count(*) filter (
      where public.bank_line_match_state(id) in ('unmatched', 'partly_matched'))
  into v_in, v_out, v_total, v_matched, v_ignored, v_unmatched
  from public.bank_statement_lines
  where association_id = p_association_id
    and (p_from is null or posted_date >= p_from)
    and (p_to is null or posted_date <= p_to);

  select coalesce(jsonb_agg(jsonb_build_object(
      'line_id', id, 'posted_date', posted_date,
      'description', description, 'amount', amount,
      'matched_amount', public.bank_line_matched_amount(id))), '[]'::jsonb)
  into v_unmatched_lines
  from public.bank_statement_lines
  where association_id = p_association_id
    and public.bank_line_match_state(id) in ('unmatched', 'partly_matched')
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
        select 1 from public.bank_statement_line_matches m
        where m.payment_id = p.id)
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
        select 1 from public.bank_statement_line_matches m
        where m.ledger_entry_id = le.id)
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
-- generate_treasurer_packet — recreated verbatim from migration 24
-- with ONE change, in the bank section: the "unmatched lines" list is
-- read from the derived match state (unmatched + partly matched) and
-- each line carries how much of it is already matched.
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
        'description', bl.description, 'amount', bl.amount,
        'matched_amount', public.bank_line_matched_amount(bl.id))
        order by bl.posted_date)
      from public.bank_statement_lines bl
      where bl.association_id = p_association_id
        and public.bank_line_match_state(bl.id)
          in ('unmatched', 'partly_matched')), '[]'::jsonb),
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
-- Grants: the new and recreated RPCs, same posture as migration 11.
-- ---------------------------------------------------------------------------

grant execute on function public.auto_match_bank_lines(uuid)
  to authenticated;
grant execute on function public.match_bank_line(uuid, uuid, uuid)
  to authenticated;
grant execute on function public.add_bank_line_matches(uuid, uuid[], uuid[])
  to authenticated;
grant execute on function public.remove_bank_line_match(uuid)
  to authenticated;
grant execute on function public.unmatch_bank_line(uuid) to authenticated;
grant execute on function public.ignore_bank_line(uuid, text)
  to authenticated;
grant execute on function public.run_bank_reconciliation(uuid, date, date)
  to authenticated;
grant execute on function public.bank_line_matched_amount(uuid)
  to authenticated;
grant execute on function public.bank_line_match_state(uuid)
  to authenticated;
