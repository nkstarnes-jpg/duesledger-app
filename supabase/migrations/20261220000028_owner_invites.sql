-- DuesLedger — Migration 28: Invite owners (Dec 20, 2026)
--
-- The gap this closes: an owner ties into an association only when
-- they show up at duesledger.com and sign in with the exact email
-- the board has on file (the pay page then offers the one-tap "Is
-- this your unit?" claim card). Nothing ever told the owners to
-- come. Nick's design (Dec 20, 2026): the invite is the FINISHING
-- step of setting up — the setup wizard gains it as its final step,
-- Home surfaces it in "Finish setting up" while anyone is left to
-- invite, and the People page carries the button + per-owner resends
-- for later. One bulk action, one queue, one email:
--
--   * invite_owners queues ONE invite per qualifying owner and
--     stamps owners.invited_at in the same transaction, so the bulk
--     button can never invite the same owner twice — a second run
--     queues zero. Qualifying means ALL of: current owner
--     (ownership_end is null), an email on file, NOT paper_only
--     (paper means paper — those owners get printed statements),
--     not yet claimed (portal_user_id is null — the same
--     "unclaimed" test the pay page uses), and invited_at is null.
--   * resend_owner_invite is the per-owner exception: one owner,
--     one explicit tap, invited_at ignored (that is its point) —
--     every other guard still applies, in plain words.
--   * The email rides the existing email_outbox (migration 27) as
--     the new kind 'owner_invite', composed here like every other
--     outbox template in this codebase (the drain in lib/email
--     sends rows unchanged). It says only what is true: sign in
--     with THIS email address, tap the card that asks if this is
--     your unit, and check-payers can ignore it — nothing changes
--     for them.
--   * Board-only, both doors: assert_board_member, the same guard
--     as every other roster write. Writes are RPC-only — the
--     outbox still has no authenticated access at all.

-- ---------------------------------------------------------------------------
-- The stamp + the new outbox kind
-- ---------------------------------------------------------------------------

alter table public.owners
  add column invited_at timestamptz;

alter type public.email_outbox_kind add value 'owner_invite';

-- ---------------------------------------------------------------------------
-- invite_owners — the bulk door. Queues the qualifying set, stamps
-- invited_at on each, and returns the counts the UI words its
-- confirmation from: how many went out, and how many current owners
-- have no email (paper statements are their channel), are paper-only,
-- were already invited, or have already signed in.
-- ---------------------------------------------------------------------------

create or replace function public.invite_owners(
  p_association_id uuid
)
returns jsonb
language plpgsql
security definer
set search_path = public
as $$
declare
  v_user uuid := auth.uid();
  v_assoc public.associations%rowtype;
  v_owner record;
  v_unit_label text;
  v_invited int := 0;
  v_no_email int := 0;
  v_paper_only int := 0;
  v_already_invited int := 0;
  v_claimed int := 0;
begin
  if v_user is null then
    raise exception 'not authenticated' using errcode = 'insufficient_privilege';
  end if;

  perform public.assert_board_member(p_association_id);

  select * into v_assoc from public.associations where id = p_association_id;
  if not found then
    raise exception 'association not found' using errcode = 'no_data_found';
  end if;

  -- One pass over the current owners sorts each into exactly one
  -- bucket. The qualifying bucket gets its email queued and its
  -- stamp set, in this transaction — the stamp IS the never-twice
  -- gate, so two runs (or two board members tapping at once) can
  -- never double-send: the second sees invited_at already set.
  for v_owner in
    select o.id, o.display_name, o.email, o.paper_only,
           o.portal_user_id, o.invited_at, u.unit_label
    from public.owners o
    join public.units u on u.id = o.unit_id
    where o.association_id = p_association_id
      and o.ownership_end is null
    order by u.unit_label, o.display_name
  loop
    if v_owner.portal_user_id is not null then
      v_claimed := v_claimed + 1;
    elsif v_owner.email is null or trim(v_owner.email) = '' then
      v_no_email := v_no_email + 1;
    elsif v_owner.paper_only then
      v_paper_only := v_paper_only + 1;
    elsif v_owner.invited_at is not null then
      v_already_invited := v_already_invited + 1;
    else
      perform public.queue_email(
        p_association_id,
        'owner_invite',
        v_owner.email,
        v_owner.display_name,
        'Your board uses DuesLedger — here''s how to see and pay your dues',
        'Hello ' || v_owner.display_name || ','
          || E'\n\nYour board at ' || v_assoc.display_name
          || ' now keeps the books in DuesLedger. You can see what '
          || v_owner.unit_label
          || ' owes and pay your dues online:'
          || E'\n\n1. Go to https://duesledger.com and sign in with this email address: '
          || v_owner.email
          || E'\n   Use this address — it is the one your board has on file, and it is how DuesLedger knows which unit is yours.'
          || E'\n\n2. Then open your pay page:'
          || E'\nhttps://duesledger.com/a/' || p_association_id || '/pay'
          || E'\n   A card there will ask if ' || v_owner.unit_label
          || ' is your unit. Tap it, and your balance is right there.'
          || E'\n\nIf you would rather keep paying by check, just ignore this email — nothing changes for you.'
          || E'\n\n— Your board at ' || v_assoc.display_name,
        null,
        null
      );

      update public.owners
      set invited_at = now()
      where id = v_owner.id;

      v_invited := v_invited + 1;
    end if;
  end loop;

  perform public.log_audit(
    p_association_id, 'owner_invites_sent', 'association', p_association_id,
    jsonb_build_object(
      'invited', v_invited,
      'no_email', v_no_email,
      'paper_only', v_paper_only,
      'already_invited', v_already_invited,
      'claimed', v_claimed
    )
  );

  return jsonb_build_object(
    'invited', v_invited,
    'no_email', v_no_email,
    'paper_only', v_paper_only,
    'already_invited', v_already_invited,
    'claimed', v_claimed
  );
end;
$$;

grant execute on function public.invite_owners(uuid) to authenticated;

-- ---------------------------------------------------------------------------
-- resend_owner_invite — the per-owner door. One owner, one tap:
-- queues exactly one more invite and moves the stamp. invited_at is
-- deliberately NOT a gate here (resending is the point), but every
-- other rule still holds, each refused in plain words.
-- ---------------------------------------------------------------------------

create or replace function public.resend_owner_invite(
  p_owner_id uuid
)
returns uuid
language plpgsql
security definer
set search_path = public
as $$
declare
  v_user uuid := auth.uid();
  v_owner public.owners%rowtype;
  v_assoc public.associations%rowtype;
  v_unit_label text;
  v_id uuid;
begin
  if v_user is null then
    raise exception 'not authenticated' using errcode = 'insufficient_privilege';
  end if;

  select * into v_owner from public.owners where id = p_owner_id;
  if not found then
    raise exception 'owner not found' using errcode = 'no_data_found';
  end if;

  perform public.assert_board_member(v_owner.association_id);

  if v_owner.ownership_end is not null then
    raise exception 'This owner no longer owns the unit, so there is nobody to invite.'
      using errcode = 'check_violation';
  end if;
  if v_owner.portal_user_id is not null then
    raise exception 'This owner has already signed in — they do not need an invite.'
      using errcode = 'check_violation';
  end if;
  if v_owner.email is null or trim(v_owner.email) = '' then
    raise exception 'This owner has no email address on file — add one first, or they get paper statements.'
      using errcode = 'check_violation';
  end if;
  if v_owner.paper_only then
    raise exception 'This owner is marked paper only — they get printed statements instead of email.'
      using errcode = 'check_violation';
  end if;

  select * into v_assoc from public.associations where id = v_owner.association_id;
  select unit_label into v_unit_label
  from public.units where id = v_owner.unit_id;

  v_id := public.queue_email(
    v_owner.association_id,
    'owner_invite',
    v_owner.email,
    v_owner.display_name,
    'Your board uses DuesLedger — here''s how to see and pay your dues',
    'Hello ' || v_owner.display_name || ','
      || E'\n\nYour board at ' || v_assoc.display_name
      || ' now keeps the books in DuesLedger. You can see what '
      || v_unit_label
      || ' owes and pay your dues online:'
      || E'\n\n1. Go to https://duesledger.com and sign in with this email address: '
      || v_owner.email
      || E'\n   Use this address — it is the one your board has on file, and it is how DuesLedger knows which unit is yours.'
      || E'\n\n2. Then open your pay page:'
      || E'\nhttps://duesledger.com/a/' || v_owner.association_id || '/pay'
      || E'\n   A card there will ask if ' || v_unit_label
      || ' is your unit. Tap it, and your balance is right there.'
      || E'\n\nIf you would rather keep paying by check, just ignore this email — nothing changes for you.'
      || E'\n\n— Your board at ' || v_assoc.display_name,
    null,
    null
  );

  update public.owners
  set invited_at = now()
  where id = p_owner_id;

  perform public.log_audit(
    v_owner.association_id, 'owner_invite_resent', 'owner', p_owner_id,
    jsonb_build_object('unit_id', v_owner.unit_id)
  );

  return v_id;
end;
$$;

grant execute on function public.resend_owner_invite(uuid) to authenticated;
