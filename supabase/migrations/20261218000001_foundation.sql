-- DuesLedger — Migration 01: foundation
-- Extensions, enums, profiles (mirrors Supabase Auth), associations, memberships.
--
-- DATA_MODEL deviations, deliberate:
-- * DATA_MODEL §2 describes a self-hosted users table with an Argon2id
--   password_hash. We use Supabase Auth instead: credentials live in
--   auth.users (managed by Supabase), and public.profiles mirrors the
--   non-credential fields. No password material ever touches public schema.
-- * Money columns are numeric(12,2) (the model's "money" type).

create extension if not exists citext;
create extension if not exists pgcrypto;

-- ---------------------------------------------------------------------------
-- Enums (DATA_MODEL §§1,2,5,8)
-- ---------------------------------------------------------------------------

create type association_type as enum ('condo', 'hoa', 'co_op', 'other');

create type subscription_status as enum ('pilot', 'active', 'past_due', 'cancelled');

create type stripe_onboarding_status as enum ('not_started', 'pending', 'active', 'restricted');

create type membership_role as enum (
  'president', 'treasurer', 'secretary', 'board_member', 'owner', 'bookkeeper_view'
);

create type portal_login_status as enum ('invited', 'active', 'never');

create type dues_cadence as enum ('monthly', 'quarterly');

create type fund_type as enum ('operating', 'reserve');

-- Board roles = the roles that can administer an association. Used by the
-- never-zero-board-admins invariant and by RLS helper functions (migration 05).
create or replace function public.is_board_role(r membership_role)
returns boolean
language sql
immutable
as $$
  select r in ('president', 'treasurer', 'secretary', 'board_member');
$$;

-- ---------------------------------------------------------------------------
-- updated_at maintenance
-- ---------------------------------------------------------------------------

create or replace function public.set_updated_at()
returns trigger
language plpgsql
as $$
begin
  new.updated_at = now();
  return new;
end;
$$;

-- ---------------------------------------------------------------------------
-- profiles — mirror of auth.users (DATA_MODEL §2, minus credentials)
-- ---------------------------------------------------------------------------

create table public.profiles (
  id uuid primary key references auth.users (id) on delete cascade,
  email citext not null unique,
  full_name text not null default '',
  phone text,
  last_login_at timestamptz,
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now()
);

create trigger profiles_set_updated_at
  before update on public.profiles
  for each row execute function public.set_updated_at();

-- Create a profile row whenever a Supabase Auth user signs up.
create or replace function public.handle_new_auth_user()
returns trigger
language plpgsql
security definer
set search_path = public
as $$
begin
  insert into public.profiles (id, email, full_name)
  values (
    new.id,
    new.email,
    coalesce(new.raw_user_meta_data ->> 'full_name', '')
  )
  on conflict (id) do nothing;
  return new;
end;
$$;

create trigger on_auth_user_created
  after insert on auth.users
  for each row execute function public.handle_new_auth_user();

-- ---------------------------------------------------------------------------
-- associations (DATA_MODEL §1)
-- ---------------------------------------------------------------------------

create table public.associations (
  id uuid primary key default gen_random_uuid(),
  legal_name text not null,
  display_name text not null,
  association_type association_type not null default 'condo',
  address_line text,
  city text,
  state text,
  zip text,
  unit_count int not null default 0 check (unit_count >= 0),
  state_of_incorporation text check (state_of_incorporation is null or char_length(state_of_incorporation) = 2),
  fiscal_year_start_month int not null default 1 check (fiscal_year_start_month between 1 and 12),
  buildings_stories_max int,
  stripe_connect_account_id text,
  stripe_onboarding_status stripe_onboarding_status not null default 'not_started',
  subscription_status subscription_status not null default 'pilot',
  subscription_plan text not null default 'flat_39',
  pilot_terms jsonb,
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now()
);

create trigger associations_set_updated_at
  before update on public.associations
  for each row execute function public.set_updated_at();

-- ---------------------------------------------------------------------------
-- memberships (DATA_MODEL §2) — user × association × role
-- ---------------------------------------------------------------------------

create table public.memberships (
  id uuid primary key default gen_random_uuid(),
  association_id uuid not null references public.associations (id) on delete cascade,
  user_id uuid not null references public.profiles (id) on delete cascade,
  role membership_role not null,
  is_primary_contact boolean not null default false,
  invited_at timestamptz,
  accepted_at timestamptz,
  portal_login_status portal_login_status not null default 'invited',
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now(),
  unique (association_id, user_id)
);

create index memberships_user_idx on public.memberships (user_id);
create index memberships_association_idx on public.memberships (association_id);

create trigger memberships_set_updated_at
  before update on public.memberships
  for each row execute function public.set_updated_at();

-- Invariant (DATA_MODEL §2): an association must always keep at least one
-- board-role member. Deleting or demoting the last board member is refused
-- at the database level, not just in the UI.
create or replace function public.enforce_not_last_board_admin()
returns trigger
language plpgsql
as $$
declare
  remaining int;
begin
  if tg_op = 'UPDATE' and not public.is_board_role(old.role) then
    return new; -- row was not a board member; nothing to protect
  end if;
  if tg_op = 'UPDATE' and public.is_board_role(new.role) then
    return new; -- still a board member after the change
  end if;

  select count(*) into remaining
  from public.memberships m
  where m.association_id = old.association_id
    and m.id <> old.id
    and public.is_board_role(m.role);

  if remaining = 0 then
    raise exception 'association % must keep at least one board member', old.association_id
      using errcode = 'check_violation';
  end if;

  if tg_op = 'DELETE' then
    return old;
  end if;
  return new;
end;
$$;

create trigger memberships_not_last_board_admin
  before update or delete on public.memberships
  for each row execute function public.enforce_not_last_board_admin();
