-- DuesLedger — Migration 06: security-definer functions
--
-- 1. import_batches status-transition guard — makes the sign-off gate
--    provable: 'committed' can only be reached from inside
--    commit_import_batch (which sets a transaction-local flag), never by
--    a direct table update through the API.
-- 2. create_association — atomic association + treasurer membership +
--    system funds (Operating, Reserve).
-- 3. commit_import_batch — the ONLY path from staged import rows to
--    units / owners / opening-balance ledger entries.

-- ---------------------------------------------------------------------------
-- 1. Status-transition guard
-- ---------------------------------------------------------------------------

create or replace function public.guard_import_batch_transition()
returns trigger
language plpgsql
as $$
begin
  if new.status = old.status then
    return new;
  end if;

  if old.status = 'in_review' and new.status = 'signed_off' then
    if new.treasurer_signoff_at is null or new.signed_off_by_user_id is null then
      raise exception 'sign-off requires treasurer_signoff_at and signed_off_by_user_id'
        using errcode = 'check_violation';
    end if;
    return new;
  end if;

  if old.status = 'signed_off' and new.status = 'committed' then
    if coalesce(current_setting('duesledger.committing', true), '') = 'true' then
      return new;
    end if;
    raise exception 'batches can only be committed via commit_import_batch'
      using errcode = 'check_violation';
  end if;

  if new.status = 'rejected' and old.status in ('in_review', 'signed_off') then
    return new;
  end if;

  raise exception 'invalid import batch transition: % -> %', old.status, new.status
    using errcode = 'check_violation';
end;
$$;

create trigger import_batches_guard_transition
  before update on public.import_batches
  for each row execute function public.guard_import_batch_transition();

-- ---------------------------------------------------------------------------
-- 2. create_association
-- ---------------------------------------------------------------------------

create or replace function public.create_association(
  p_legal_name text,
  p_display_name text,
  p_association_type association_type default 'condo',
  p_address_line text default null,
  p_city text default null,
  p_state text default null,
  p_zip text default null,
  p_fiscal_year_start_month int default 1
)
returns uuid
language plpgsql
security definer
set search_path = public
as $$
declare
  v_user uuid := auth.uid();
  v_assoc uuid;
begin
  if v_user is null then
    raise exception 'not authenticated' using errcode = 'insufficient_privilege';
  end if;
  if coalesce(trim(p_legal_name), '') = '' then
    raise exception 'legal_name is required' using errcode = 'check_violation';
  end if;

  insert into public.associations (
    legal_name, display_name, association_type,
    address_line, city, state, zip, fiscal_year_start_month,
    state_of_incorporation
  ) values (
    trim(p_legal_name),
    coalesce(nullif(trim(p_display_name), ''), trim(p_legal_name)),
    coalesce(p_association_type, 'condo'),
    p_address_line, p_city, p_state, p_zip,
    coalesce(p_fiscal_year_start_month, 1),
    upper(p_state)
  )
  returning id into v_assoc;

  -- The creator is the founding treasurer and primary contact.
  insert into public.memberships (
    association_id, user_id, role, is_primary_contact,
    invited_at, accepted_at, portal_login_status
  ) values (
    v_assoc, v_user, 'treasurer', true, now(), now(), 'active'
  );

  -- System funds: the two pots. Created here so they can never be missed.
  insert into public.funds (association_id, fund_type, name, is_system) values
    (v_assoc, 'operating', 'Operating', true),
    (v_assoc, 'reserve',   'Reserve',   true);

  return v_assoc;
end;
$$;

grant execute on function public.create_association(text, text, association_type, text, text, text, text, int)
  to authenticated;

-- ---------------------------------------------------------------------------
-- 3. commit_import_batch — the sign-off gate's enforcement point.
-- Refuses unless: caller is a board member of the batch's association,
-- the batch is 'signed_off', and it has zero error rows. On success it
-- creates units + owners and posts opening balances to the OPERATING
-- fund as opening_balance ledger entries (an opening balance is what the
-- unit owes the association; the operating/reserve split of a legacy
-- spreadsheet balance is unknowable, so the whole amount lands in
-- operating and the treasurer reclassifies with an explicit transfer if
-- needed — see README "Assumptions").
-- ---------------------------------------------------------------------------

create or replace function public.commit_import_batch(p_batch_id uuid)
returns jsonb
language plpgsql
security definer
set search_path = public
as $$
declare
  v_user uuid := auth.uid();
  v_batch public.import_batches%rowtype;
  v_operating_fund uuid;
  v_row public.import_rows%rowtype;
  v_unit uuid;
  v_owner uuid;
  v_units int := 0;
  v_owners int := 0;
  v_opening int := 0;
begin
  if v_user is null then
    raise exception 'not authenticated' using errcode = 'insufficient_privilege';
  end if;

  select * into v_batch
  from public.import_batches
  where id = p_batch_id
  for update;

  if not found then
    raise exception 'import batch not found' using errcode = 'no_data_found';
  end if;

  if not exists (
    select 1 from public.memberships m
    where m.association_id = v_batch.association_id
      and m.user_id = v_user
      and public.is_board_role(m.role)
  ) then
    raise exception 'only a board member can commit an import batch'
      using errcode = 'insufficient_privilege';
  end if;

  if v_batch.status <> 'signed_off' then
    raise exception 'batch must be signed off by the treasurer before it can be committed (status is %)',
      v_batch.status using errcode = 'check_violation';
  end if;

  if v_batch.error_rows > 0 then
    raise exception 'batch has % error rows; fix the CSV, reject this batch, and upload a corrected one',
      v_batch.error_rows using errcode = 'check_violation';
  end if;

  select id into v_operating_fund
  from public.funds
  where association_id = v_batch.association_id
    and is_system and fund_type = 'operating' and parent_fund_id is null;

  if v_operating_fund is null then
    raise exception 'association has no system operating fund' using errcode = 'check_violation';
  end if;

  for v_row in
    select * from public.import_rows
    where batch_id = p_batch_id
    order by row_number
  loop
    insert into public.units (association_id, unit_label)
    values (v_batch.association_id, v_row.unit_label)
    returning id into v_unit;
    v_units := v_units + 1;

    insert into public.owners (
      association_id, unit_id, display_name, email, phone, mailing_address,
      ownership_start
    ) values (
      v_batch.association_id, v_unit, v_row.owner_name, v_row.email,
      v_row.phone, v_row.mailing_address, current_date
    )
    returning id into v_owner;
    v_owners := v_owners + 1;

    if v_row.opening_balance is not null and v_row.opening_balance <> 0 then
      insert into public.ledger_entries (
        association_id, fund_id, unit_id, entry_type, amount, memo,
        source_type, source_id, created_by_user_id
      ) values (
        v_batch.association_id, v_operating_fund, v_unit, 'opening_balance',
        v_row.opening_balance,
        'Opening balance from roster import (batch ' || left(p_batch_id::text, 8) || ')',
        'import_batch', p_batch_id, v_user
      );
      v_opening := v_opening + 1;
    end if;

    update public.import_rows
    set created_unit_id = v_unit, created_owner_id = v_owner
    where id = v_row.id;
  end loop;

  perform set_config('duesledger.committing', 'true', true);

  update public.import_batches
  set status = 'committed', committed_at = now()
  where id = p_batch_id;

  return jsonb_build_object(
    'batch_id', p_batch_id,
    'units_created', v_units,
    'owners_created', v_owners,
    'opening_balances_posted', v_opening
  );
end;
$$;

grant execute on function public.commit_import_batch(uuid) to authenticated;
