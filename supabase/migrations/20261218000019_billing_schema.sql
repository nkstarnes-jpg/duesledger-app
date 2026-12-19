-- ============================================================================
-- DuesLedger — Stage 2 (with Phase 5): $39/mo platform billing — schema
-- Migration 19: the subscriptions table (DATA_MODEL §16).
--
-- This is DuesLedger's OWN billing: boards pay Camfront LLC a flat
-- $39/mo subscription on the PLATFORM Stripe account. It is strictly
-- separate from dues collection: association dues run as direct charges
-- on each association's own Connect account and never touch this table,
-- and no application fee is ever skimmed from dues (see
-- src/lib/stripe/connect.ts). This table stores Stripe ids and status
-- only — never card or bank details (the never-store list).
--
-- associations.subscription_status (migration 01) stays the coarse,
-- app-wide mirror of the subscription state; this table carries the
-- detail (customer/subscription ids, period end, trial, founding flag).
-- set_subscription_from_stripe (migration 20) keeps the two in sync.
-- ============================================================================

create type public.billing_interval as enum ('monthly', 'annual');

create table public.subscriptions (
  id uuid primary key default gen_random_uuid(),
  association_id uuid not null unique
    references public.associations (id) on delete cascade,
  -- Stripe ids on DuesLedger's platform account — NOT Connect ids.
  stripe_customer_id text,
  stripe_subscription_id text unique,
  plan text not null default 'flat_39' check (plan = 'flat_39'),
  billing_interval public.billing_interval not null default 'monthly',
  status public.subscription_status not null default 'pilot',
  -- DATA_MODEL §16's pilot flag: true while the association is in its
  -- founding/pilot period (trialing or not yet converted).
  is_pilot boolean not null default true,
  -- True once the FOUNDINGBOARD promotion has been applied to the
  -- subscription (set by the webhook sync from the Stripe discount).
  founding_board boolean not null default false,
  current_period_end timestamptz,
  trial_end timestamptz,
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now()
);

create trigger subscriptions_set_updated_at
  before update on public.subscriptions
  for each row execute function public.set_updated_at();

create index subscriptions_stripe_customer_idx
  on public.subscriptions (stripe_customer_id)
  where stripe_customer_id is not null;
