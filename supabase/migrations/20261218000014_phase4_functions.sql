-- DuesLedger — Migration 14: Phase 4 functions — the owner-portal claim,
-- ballot casting + results, expense recording/reversal, the document
-- visibility attestation, check numbers on manual payments, and the
-- document vault's storage bucket + policies.
--
-- Every write below follows the Phase 2/3 pattern: a security-definer
-- RPC that checks the caller's role itself, so the rule holds no matter
-- which client calls it.

-- ---------------------------------------------------------------------------
-- claim_owner_portal — the back half of magic-link login.
--
-- A homeowner signs in with an emailed one-time link (Supabase Auth OTP);
-- proving control of the inbox IS the identity check. On the first
-- sign-in the app calls this RPC, which links every CURRENT owner record
-- carrying that email to the signed-in user and grants the 'owner'
-- membership that unlocks the association's screens. It never touches
-- a record already linked to a different user, and it never creates or
-- downgrades a board membership — on conflict it leaves roles alone.
-- ---------------------------------------------------------------------------

create or replace function public.claim_owner_portal()
returns jsonb
language plpgsql
security definer
set search_path = public
as $$
declare
  v_user uuid := auth.uid();
  v_email citext;
  v_owners int := 0;
  v_associations int := 0;
begin
  if v_user is null then
    raise exception 'not authenticated' using errcode = 'insufficient_privilege';
  end if;

  select email into v_email from public.profiles where id = v_user;
  if v_email is null then
    raise exception 'no profile for this login' using errcode = 'no_data_found';
  end if;

  with claimed as (
    update public.owners o
    set portal_user_id = v_user
    where o.email = v_email
      and o.ownership_end is null
      and (o.portal_user_id is null or o.portal_user_id = v_user)
    returning o.association_id
  ),
  granted as (
    insert into public.memberships (
      association_id, user_id, role, invited_at, accepted_at,
      portal_login_status
    )
    select distinct c.association_id, v_user,
           'owner'::membership_role, now(), now(),
           'active'::portal_login_status
    from claimed c
    on conflict (association_id, user_id) do nothing
    returning association_id
  )
  select
    (select count(*) from claimed),
    (select count(*) from granted)
  into v_owners, v_associations;

  -- Owners who already had a membership row (invited earlier) get
  -- their portal status flipped to active.
  update public.memberships m
  set portal_login_status = 'active', accepted_at = coalesce(m.accepted_at, now())
  where m.user_id = v_user
    and m.role = 'owner'
    and m.portal_login_status <> 'active'
    and exists (
      select 1 from public.owners o
      where o.association_id = m.association_id
        and o.portal_user_id = v_user
        and o.ownership_end is null
    );

  return jsonb_build_object(
    'owners_linked', v_owners,
    'memberships_granted', v_associations
  );
end;
$$;

grant execute on function public.claim_owner_portal() to authenticated;

-- ---------------------------------------------------------------------------
-- cast_ballot — the only path that writes a ballot.
-- Rules: the vote is open (and inside its window when one is set); the
-- caller is the CURRENT owner of the unit they vote for; the choice is
-- one of the vote's options; the bylaws' delinquency filter, when the
-- board turned it on, refuses a unit carrying a balance; and the
-- (vote_id, unit_id) unique index makes a second ballot impossible.
-- ---------------------------------------------------------------------------

create or replace function public.cast_ballot(
  p_vote_id uuid,
  p_unit_id uuid,
  p_choice text
)
returns jsonb
language plpgsql
security definer
set search_path = public
as $$
declare
  v_user uuid := auth.uid();
  v_vote public.votes%rowtype;
  v_balance numeric(12,2);
  v_ballot uuid;
begin
  if v_user is null then
    raise exception 'not authenticated' using errcode = 'insufficient_privilege';
  end if;

  select * into v_vote from public.votes where id = p_vote_id;
  if not found then
    raise exception 'vote not found' using errcode = 'no_data_found';
  end if;

  if v_vote.status <> 'open' then
    raise exception 'this vote is not open (status is %)', v_vote.status
      using errcode = 'check_violation';
  end if;
  if v_vote.opens_at is not null and now() < v_vote.opens_at then
    raise exception 'this vote has not opened yet' using errcode = 'check_violation';
  end if;
  if v_vote.closes_at is not null and now() > v_vote.closes_at then
    raise exception 'this vote has closed' using errcode = 'check_violation';
  end if;

  if not exists (
    select 1 from public.owners o
    where o.unit_id = p_unit_id
      and o.association_id = v_vote.association_id
      and o.portal_user_id = v_user
      and o.ownership_end is null
  ) then
    raise exception 'only the unit''s current owner can cast its ballot'
      using errcode = 'insufficient_privilege';
  end if;

  if not exists (
    select 1 from jsonb_array_elements_text(v_vote.options) opt
    where opt = p_choice
  ) then
    raise exception 'choice is not one of this vote''s options'
      using errcode = 'check_violation';
  end if;

  if v_vote.exclude_delinquent then
    select coalesce(sum(amount), 0) into v_balance
    from public.ledger_entries where unit_id = p_unit_id;
    if v_balance > 0 then
      raise exception 'this unit has a balance due, and this vote is limited to owners who are current'
        using errcode = 'check_violation';
    end if;
  end if;

  begin
    insert into public.ballots (
      association_id, vote_id, unit_id, choice, cast_by_user_id
    ) values (
      v_vote.association_id, p_vote_id, p_unit_id, p_choice, v_user
    )
    returning id into v_ballot;
  exception when unique_violation then
    raise exception 'this unit has already cast a ballot in this vote'
      using errcode = 'check_violation';
  end;

  return jsonb_build_object('ballot_id', v_ballot, 'choice', p_choice);
end;
$$;

grant execute on function public.cast_ballot(uuid, uuid, text) to authenticated;

-- ---------------------------------------------------------------------------
-- get_vote_results — totals only, never individual ballots. Board
-- members see totals any time (they run the vote); owners see them
-- only once the vote is closed (BUILD_ORDER Phase 4: "results visible
-- after close"). Also returns turnout (how many units voted) without
-- saying how any unit voted.
-- ---------------------------------------------------------------------------

create or replace function public.get_vote_results(p_vote_id uuid)
returns jsonb
language plpgsql
security definer
set search_path = public
as $$
declare
  v_user uuid := auth.uid();
  v_vote public.votes%rowtype;
  v_board boolean;
  v_totals jsonb;
  v_cast int;
  v_eligible int;
begin
  if v_user is null then
    raise exception 'not authenticated' using errcode = 'insufficient_privilege';
  end if;

  select * into v_vote from public.votes where id = p_vote_id;
  if not found then
    raise exception 'vote not found' using errcode = 'no_data_found';
  end if;

  if not public.is_association_member(v_vote.association_id) then
    raise exception 'only a member of this association can see its votes'
      using errcode = 'insufficient_privilege';
  end if;

  v_board := public.is_association_board_member(v_vote.association_id);

  select count(*) into v_cast
  from public.ballots where vote_id = p_vote_id;

  select count(*) into v_eligible
  from public.units where association_id = v_vote.association_id;

  if not v_board and v_vote.status <> 'closed' then
    return jsonb_build_object(
      'status', v_vote.status,
      'ballots_cast', v_cast,
      'eligible_units', v_eligible,
      'totals', null,
      'note', 'Results are published when the vote closes.'
    );
  end if;

  select coalesce(jsonb_object_agg(t.choice, t.n), '{}'::jsonb)
  into v_totals
  from (
    select choice, count(*)::int as n
    from public.ballots where vote_id = p_vote_id
    group by choice
  ) t;

  v_totals := coalesce(v_totals, '{}'::jsonb);

  -- Every option appears, even with zero votes.
  select v_totals || coalesce(jsonb_object_agg(opt, 0), '{}'::jsonb)
  into v_totals
  from jsonb_array_elements_text(v_vote.options) opt
  where not (v_totals ? opt);

  return jsonb_build_object(
    'status', v_vote.status,
    'ballots_cast', v_cast,
    'eligible_units', v_eligible,
    'totals', v_totals
  );
end;
$$;

grant execute on function public.get_vote_results(uuid) to authenticated;

-- ---------------------------------------------------------------------------
-- record_expense — a bill the association paid. Board only. Writes the
-- expense record AND its ledger entry in one transaction: entry_type
-- 'expense', negative (money out of the fund), no unit (association-
-- level), source pointing back at the expense row. The fund is named
-- explicitly by the treasurer — operating vs reserve is a human call
-- the books then keep forever.
-- ---------------------------------------------------------------------------

create or replace function public.record_expense(
  p_association_id uuid,
  p_fund_id uuid,
  p_amount numeric,
  p_category text default 'general',
  p_vendor text default null,
  p_expense_date date default null,
  p_notes text default null,
  p_receipt_document_id uuid default null
)
returns jsonb
language plpgsql
security definer
set search_path = public
as $$
declare
  v_user uuid := auth.uid();
  v_expense uuid;
  v_entry uuid;
  v_memo text;
begin
  perform public.assert_board_member(p_association_id);

  if p_amount is null or p_amount <= 0 then
    raise exception 'amount must be positive' using errcode = 'check_violation';
  end if;

  if not exists (
    select 1 from public.funds
    where id = p_fund_id and association_id = p_association_id
  ) then
    raise exception 'fund does not belong to this association'
      using errcode = 'check_violation';
  end if;

  if p_receipt_document_id is not null and not exists (
    select 1 from public.documents
    where id = p_receipt_document_id and association_id = p_association_id
  ) then
    raise exception 'receipt document does not belong to this association'
      using errcode = 'check_violation';
  end if;

  v_memo := coalesce(nullif(trim(p_vendor), ''), 'Expense')
    || ' — ' || coalesce(nullif(trim(p_category), ''), 'general')
    || case
         when coalesce(trim(p_notes), '') <> ''
           then ': ' || trim(p_notes)
         else ''
       end;

  insert into public.expenses (
    association_id, fund_id, amount, category, vendor, expense_date,
    notes, receipt_document_id, created_by_user_id
  ) values (
    p_association_id, p_fund_id, p_amount,
    coalesce(nullif(trim(p_category), ''), 'general'),
    nullif(trim(p_vendor), ''),
    coalesce(p_expense_date, current_date),
    coalesce(p_notes, ''),
    p_receipt_document_id, v_user
  )
  returning id into v_expense;

  insert into public.ledger_entries (
    association_id, fund_id, unit_id, entry_type, amount, memo,
    source_type, source_id, created_by_user_id
  ) values (
    p_association_id, p_fund_id, null, 'expense', -p_amount, v_memo,
    'expense', v_expense, v_user
  )
  returning id into v_entry;

  update public.expenses set ledger_entry_id = v_entry where id = v_expense;

  perform public.log_audit(
    p_association_id, 'expense_recorded', 'expense', v_expense,
    jsonb_build_object(
      'amount', p_amount, 'fund_id', p_fund_id,
      'category', coalesce(nullif(trim(p_category), ''), 'general'),
      'vendor', nullif(trim(p_vendor), ''),
      'receipt_document_id', p_receipt_document_id
    )
  );

  return jsonb_build_object(
    'expense_id', v_expense, 'ledger_entry_id', v_entry);
end;
$$;

grant execute on function public.record_expense(
  uuid, uuid, numeric, text, text, date, text, uuid) to authenticated;

-- ---------------------------------------------------------------------------
-- reverse_expense — the correction path. The original entry is never
-- touched; a 'reversal' entry puts the money back and the expense row
-- records which entry reversed it. An expense reverses at most once.
-- ---------------------------------------------------------------------------

create or replace function public.reverse_expense(
  p_expense_id uuid,
  p_reason text default null
)
returns jsonb
language plpgsql
security definer
set search_path = public
as $$
declare
  v_expense public.expenses%rowtype;
  v_reversal uuid;
begin
  select * into v_expense from public.expenses where id = p_expense_id;
  if not found then
    raise exception 'expense not found' using errcode = 'no_data_found';
  end if;

  perform public.assert_board_member(v_expense.association_id);

  if v_expense.ledger_entry_id is null then
    raise exception 'this expense has no ledger entry to reverse'
      using errcode = 'check_violation';
  end if;
  if v_expense.reversal_entry_id is not null then
    raise exception 'this expense has already been reversed'
      using errcode = 'check_violation';
  end if;

  insert into public.ledger_entries (
    association_id, fund_id, unit_id, entry_type, amount, memo,
    source_type, source_id, reverses_entry_id, created_by_user_id
  ) values (
    v_expense.association_id, v_expense.fund_id, null, 'reversal',
    v_expense.amount,
    'Reversal of expense: ' || coalesce(v_expense.vendor, 'expense')
      || case
           when coalesce(trim(p_reason), '') <> ''
             then ' — ' || trim(p_reason)
           else ''
         end,
    'expense', v_expense.id, v_expense.ledger_entry_id, auth.uid()
  )
  returning id into v_reversal;

  update public.expenses
  set reversal_entry_id = v_reversal
  where id = v_expense.id;

  perform public.log_audit(
    v_expense.association_id, 'expense_reversed', 'expense', v_expense.id,
    jsonb_build_object(
      'amount', v_expense.amount,
      'reversal_entry_id', v_reversal,
      'reason', nullif(trim(p_reason), '')
    )
  );

  return jsonb_build_object(
    'expense_id', v_expense.id, 'reversal_entry_id', v_reversal);
end;
$$;

grant execute on function public.reverse_expense(uuid, text) to authenticated;

-- ---------------------------------------------------------------------------
-- set_document_visibility — the ONLY app path that publishes a vault
-- document to owners. Flipping a document to 'owners' requires the
-- board member to attest, in the same call, that the document has
-- been reviewed and redacted (BUILD_ORDER Phase 4). The attestation
-- is stamped on the row and written to the audit log (DATA_MODEL §15:
-- document visibility changes are audited).
-- ---------------------------------------------------------------------------

create or replace function public.set_document_visibility(
  p_document_id uuid,
  p_visibility document_visibility,
  p_redaction_attested boolean default false
)
returns jsonb
language plpgsql
security definer
set search_path = public
as $$
declare
  v_user uuid := auth.uid();
  v_doc public.documents%rowtype;
begin
  select * into v_doc from public.documents where id = p_document_id;
  if not found then
    raise exception 'document not found' using errcode = 'no_data_found';
  end if;

  perform public.assert_board_member(v_doc.association_id);

  if p_visibility = 'owners' and v_doc.visibility <> 'owners' then
    if not coalesce(p_redaction_attested, false) then
      raise exception 'before owners can see a document, a board member must attest it has been reviewed and redacted'
        using errcode = 'check_violation';
    end if;
    update public.documents
    set visibility = 'owners',
        redacted = true,
        redaction_attested_at = now(),
        redaction_attested_by_user_id = v_user
    where id = p_document_id;
  elsif p_visibility = 'board_only' and v_doc.visibility <> 'board_only' then
    update public.documents
    set visibility = 'board_only'
    where id = p_document_id;
  end if;

  perform public.log_audit(
    v_doc.association_id, 'document_visibility', 'document', p_document_id,
    jsonb_build_object(
      'from', v_doc.visibility, 'to', p_visibility,
      'redaction_attested', coalesce(p_redaction_attested, false)
    )
  );

  return jsonb_build_object(
    'document_id', p_document_id, 'visibility', p_visibility);
end;
$$;

grant execute on function public.set_document_visibility(
  uuid, document_visibility, boolean) to authenticated;

-- ---------------------------------------------------------------------------
-- record_manual_payment — recreated from migration 08 with ONE added
-- parameter, p_check_number (defaulted, appended last, so every
-- existing call resolves unchanged). A paper check's number lands on
-- the payment row; allocation and ledger posting are byte-for-byte the
-- Phase 2 path — a check and an ACH payment are indistinguishable in
-- the books, which is the point. The old signature is dropped first
-- so PostgREST never sees two overloads.
-- ---------------------------------------------------------------------------

drop function public.record_manual_payment(
  uuid, uuid, uuid, payment_method, numeric, date, text);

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

  v_post := public.post_payment_to_ledger(v_payment_id);

  return jsonb_build_object(
    'payment_id', v_payment_id, 'posting', v_post,
    'memo', coalesce(p_memo, ''));
end;
$$;

grant execute on function public.record_manual_payment(
  uuid, uuid, uuid, payment_method, numeric, date, text, text)
  to authenticated;

-- ---------------------------------------------------------------------------
-- The vault's storage bucket (DATA_MODEL §10: private buckets, signed
-- URLs, no public links). Object names are namespaced by association:
--   {association_id}/{document_id}/{file name}
-- Board members of that association manage its objects; any member can
-- READ an object only when its document row is owner-visible. These
-- statements run only where the Supabase storage schema exists (the
-- hosted project and the local stack) — the PGlite test harness has no
-- storage schema and skips this block by design.
-- ---------------------------------------------------------------------------

do $$
begin
  if exists (select 1 from pg_namespace where nspname = 'storage') then
    execute $sql$
      insert into storage.buckets (id, name, public)
      values ('documents', 'documents', false)
      on conflict (id) do nothing
    $sql$;

    execute $sql$
      create policy documents_bucket_select on storage.objects
        for select to authenticated
        using (
          bucket_id = 'documents'
          and (
            public.is_association_board_member(
              ((storage.foldername(name))[1])::uuid)
            or exists (
              select 1 from public.documents d
              where d.storage_key = storage.objects.name
                and d.visibility = 'owners'
                and public.is_association_member(d.association_id)
            )
          )
        )
    $sql$;

    execute $sql$
      create policy documents_bucket_insert on storage.objects
        for insert to authenticated
        with check (
          bucket_id = 'documents'
          and public.is_association_board_member(
            ((storage.foldername(name))[1])::uuid)
        )
    $sql$;

    execute $sql$
      create policy documents_bucket_update on storage.objects
        for update to authenticated
        using (
          bucket_id = 'documents'
          and public.is_association_board_member(
            ((storage.foldername(name))[1])::uuid)
        )
        with check (
          bucket_id = 'documents'
          and public.is_association_board_member(
            ((storage.foldername(name))[1])::uuid)
        )
    $sql$;

    execute $sql$
      create policy documents_bucket_delete on storage.objects
        for delete to authenticated
        using (
          bucket_id = 'documents'
          and public.is_association_board_member(
            ((storage.foldername(name))[1])::uuid)
        )
    $sql$;
  end if;
exception
  when others then
    raise notice 'storage bucket setup skipped: %', sqlerrm;
end;
$$;
