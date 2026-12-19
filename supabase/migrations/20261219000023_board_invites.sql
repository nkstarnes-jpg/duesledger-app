-- DuesLedger — Migration 23: board invites
--
-- Until now an association's board was whoever created it: memberships
-- could only be born inside create_association, so a real board of
-- three neighbors had no way to get its second and third members in.
-- This migration adds the invite half of the flow:
--
--   * board_invites — a board member invites an email address to join
--     the board with a role (the membership_role vocabulary, reused
--     as-is). An invite is a claim waiting to be picked up, nothing
--     more: it grants nothing until accepted.
--   * accept_board_invite — the ONLY way an invite becomes a
--     membership. Security definer, and it trusts nothing from the
--     client: the caller's email is read from their own profile row
--     (which mirrors auth.users) and must equal the invite's email.
--   * my_pending_board_invites — the claim surface for the signed-in
--     home screen. Same server-side email match; returns the
--     association's display name because the invitee is not a member
--     yet and RLS quite rightly hides the association row from them.
--
-- The never-zero-board-admins invariant (migration 01) is untouched
-- and cannot be weakened by anything here: accepting only ever ADDS
-- a membership, and cancelling deletes an invite, never a member.

-- ---------------------------------------------------------------------------
-- The caller's own email, from their profile (mirrors auth.users).
-- Security definer so RLS policies can use it without recursing into
-- the profiles policies.
-- ---------------------------------------------------------------------------

create or replace function public.current_profile_email()
returns citext
language sql
stable
security definer
set search_path = public
as $$
  select email from public.profiles where id = auth.uid()
$$;

revoke execute on function public.current_profile_email() from public;
grant execute on function public.current_profile_email() to authenticated;

-- ---------------------------------------------------------------------------
-- board_invites
-- ---------------------------------------------------------------------------

create table public.board_invites (
  id uuid primary key default gen_random_uuid(),
  association_id uuid not null references public.associations (id) on delete cascade,
  email citext not null,
  role membership_role not null,
  invited_by_user_id uuid references public.profiles (id) on delete set null,
  created_at timestamptz not null default now(),
  accepted_at timestamptz,
  accepted_by_user_id uuid references public.profiles (id) on delete set null
);

create index board_invites_association_idx
  on public.board_invites (association_id);
create index board_invites_email_idx
  on public.board_invites (email);

-- One live invite per address per association: re-inviting the same
-- person updates nothing and stacks nothing — the board cancels the
-- old row first (the insert simply fails with a clear message).
create unique index board_invites_one_pending_per_email
  on public.board_invites (association_id, email)
  where accepted_at is null;

alter table public.board_invites enable row level security;

-- Board members see and manage their association's invites. The
-- invited person sees their own pending invite (email matched
-- server-side against their profile) so the claim card can exist;
-- they can do nothing else with the table.
create policy board_invites_select_board_or_invitee on public.board_invites
  for select to authenticated
  using (
    public.is_association_board_member(association_id)
    or (
      accepted_at is null
      and email = public.current_profile_email()
    )
  );

create policy board_invites_insert_board on public.board_invites
  for insert to authenticated
  with check (
    public.is_association_board_member(association_id)
    and (invited_by_user_id is null or invited_by_user_id = auth.uid())
  );

create policy board_invites_delete_board on public.board_invites
  for delete to authenticated
  using (public.is_association_board_member(association_id));

-- No UPDATE policy for authenticated on purpose: the only update an
-- invite ever gets is the acceptance stamp, and that happens inside
-- accept_board_invite below.

grant select, insert, delete on public.board_invites to authenticated;
grant all on public.board_invites to service_role;

-- ---------------------------------------------------------------------------
-- my_pending_board_invites — pending invites addressed to the caller.
-- The email match happens here, against the caller's profile — never
-- against anything the client supplied.
-- ---------------------------------------------------------------------------

create or replace function public.my_pending_board_invites()
returns table (
  invite_id uuid,
  association_id uuid,
  association_name text,
  role membership_role,
  created_at timestamptz
)
language plpgsql
stable
security definer
set search_path = public
as $$
declare
  v_email citext;
begin
  if auth.uid() is null then
    return;
  end if;

  select p.email into v_email
  from public.profiles p where p.id = auth.uid();
  if v_email is null then
    return;
  end if;

  return query
    select bi.id, bi.association_id, a.display_name, bi.role, bi.created_at
    from public.board_invites bi
    join public.associations a on a.id = bi.association_id
    where bi.email = v_email
      and bi.accepted_at is null
    order by bi.created_at asc;
end;
$$;

revoke execute on function public.my_pending_board_invites() from public;
grant execute on function public.my_pending_board_invites() to authenticated;

-- ---------------------------------------------------------------------------
-- accept_board_invite — turn an invite into a membership. The caller
-- must be signed in, and the invite must be addressed to the caller's
-- own email (read from their profile, never from a parameter).
-- Accepting is idempotent: a second accept is a no-op that reports
-- the membership already exists, and an existing membership is never
-- re-roled by an invite — the board changes roles deliberately, not
-- as a side effect of an old email.
-- ---------------------------------------------------------------------------

create or replace function public.accept_board_invite(p_invite_id uuid)
returns jsonb
language plpgsql
security definer
set search_path = public
as $$
declare
  v_invite public.board_invites%rowtype;
  v_email citext;
  v_existing_role membership_role;
begin
  if auth.uid() is null then
    raise exception 'sign in to accept a board invite'
      using errcode = 'insufficient_privilege';
  end if;

  select * into v_invite
  from public.board_invites where id = p_invite_id;
  if not found then
    raise exception 'invite not found' using errcode = 'no_data_found';
  end if;

  select email into v_email
  from public.profiles where id = auth.uid();
  if v_email is null or v_invite.email <> v_email then
    raise exception 'this invite was sent to a different email address'
      using errcode = 'insufficient_privilege';
  end if;

  if v_invite.accepted_at is not null then
    return jsonb_build_object(
      'accepted', false, 'reason', 'already_accepted',
      'association_id', v_invite.association_id);
  end if;

  select role into v_existing_role
  from public.memberships
  where association_id = v_invite.association_id
    and user_id = auth.uid();

  if v_existing_role is null then
    insert into public.memberships (
      association_id, user_id, role, invited_at, accepted_at,
      portal_login_status
    ) values (
      v_invite.association_id, auth.uid(), v_invite.role,
      v_invite.created_at, now(), 'active'
    );
  end if;

  update public.board_invites
  set accepted_at = now(), accepted_by_user_id = auth.uid()
  where id = v_invite.id;

  return jsonb_build_object(
    'accepted', true,
    'already_member', v_existing_role is not null,
    'association_id', v_invite.association_id,
    'role', coalesce(v_existing_role, v_invite.role));
end;
$$;

revoke execute on function public.accept_board_invite(uuid) from public;
grant execute on function public.accept_board_invite(uuid) to authenticated;
