-- ============================================================================
-- DuesLedger — Stage 2 (with Phase 5): $39/mo platform billing — functions
-- Migration 20.
--
-- Two write paths, mirroring the Phase 2 payment design:
--
--   link_stripe_customer — called by the billing server action with the
--     board member's own session right after the platform Stripe
--     customer is created. Board-gated; the customer id is sticky (a
--     second, different customer id is refused, so a subscription can
--     never be silently re-pointed at someone else's customer).
--
--   set_subscription_from_stripe — the webhook state sync. Like
--     apply_payment_transition it is service_role ONLY (execute revoked
--     from every other role): no signed-in user can drive billing state.
--     It resolves the row by subscription id, then customer id, then
--     association id; maps Stripe's subscription status onto the
--     subscription_status enum; and mirrors the result onto
--     associations.subscription_status in the same transaction.
--
-- Status mapping (Stripe → subscription_status):
--   trialing           → pilot     (still $0 — the founding trial path)
--   active             → active
--   past_due, unpaid,
--   paused             → past_due
--   canceled,
--   incomplete_expired → cancelled
--   incomplete         → no-op verdict (checkout never finished; there
--                        is nothing truthful to record yet)
-- ============================================================================

-- ----------------------------------------------------------------------------
-- link_stripe_customer
-- ----------------------------------------------------------------------------
create or replace function public.link_stripe_customer(
  p_association_id uuid,
  p_stripe_customer_id text
)
returns jsonb
language plpgsql
security definer
set search_path = public
as $$
declare
  v_row public.subscriptions%rowtype;
begin
  perform public.assert_board_member(p_association_id);

  if p_stripe_customer_id is null or btrim(p_stripe_customer_id) = '' then
    raise exception 'a Stripe customer id is required'
      using errcode = 'invalid_parameter_value';
  end if;

  select * into v_row
  from public.subscriptions
  where association_id = p_association_id
  for update;

  if not found then
    insert into public.subscriptions (association_id, stripe_customer_id)
    values (p_association_id, p_stripe_customer_id)
    returning * into v_row;
  elsif v_row.stripe_customer_id is null then
    update public.subscriptions
    set stripe_customer_id = p_stripe_customer_id
    where id = v_row.id
    returning * into v_row;
  elsif v_row.stripe_customer_id <> p_stripe_customer_id then
    raise exception
      'this association is already linked to a different Stripe customer'
      using errcode = 'unique_violation';
  end if;

  perform public.log_audit(
    p_association_id, 'billing_customer_linked', 'subscription', v_row.id,
    jsonb_build_object('stripe_customer_id', p_stripe_customer_id));

  return jsonb_build_object(
    'subscription_id', v_row.id,
    'stripe_customer_id', v_row.stripe_customer_id,
    'status', v_row.status);
end;
$$;

-- ----------------------------------------------------------------------------
-- set_subscription_from_stripe — webhook sync, service_role only.
-- ----------------------------------------------------------------------------
create or replace function public.set_subscription_from_stripe(
  p_stripe_status text,
  p_stripe_subscription_id text default null,
  p_stripe_customer_id text default null,
  p_association_id uuid default null,
  p_billing_interval public.billing_interval default null,
  p_current_period_end timestamptz default null,
  p_trial_end timestamptz default null,
  p_founding_board boolean default false
)
returns jsonb
language plpgsql
security definer
set search_path = public
as $$
declare
  v_row public.subscriptions%rowtype;
  v_status public.subscription_status;
begin
  v_status := case p_stripe_status
    when 'trialing' then 'pilot'::public.subscription_status
    when 'active' then 'active'::public.subscription_status
    when 'past_due' then 'past_due'::public.subscription_status
    when 'unpaid' then 'past_due'::public.subscription_status
    when 'paused' then 'past_due'::public.subscription_status
    when 'canceled' then 'cancelled'::public.subscription_status
    when 'incomplete_expired' then 'cancelled'::public.subscription_status
    when 'incomplete' then null
    else null
  end;

  if v_status is null then
    return jsonb_build_object(
      'applied', false, 'reason', 'unmapped_status',
      'stripe_status', p_stripe_status);
  end if;

  select * into v_row
  from public.subscriptions
  where (p_stripe_subscription_id is not null
           and stripe_subscription_id = p_stripe_subscription_id)
     or (p_stripe_customer_id is not null
           and stripe_customer_id = p_stripe_customer_id)
     or (p_association_id is not null
           and association_id = p_association_id)
  order by
    case
      when p_stripe_subscription_id is not null
        and stripe_subscription_id = p_stripe_subscription_id then 0
      when p_stripe_customer_id is not null
        and stripe_customer_id = p_stripe_customer_id then 1
      else 2
    end
  limit 1
  for update;

  if not found then
    return jsonb_build_object('applied', false, 'reason', 'unknown_subscription');
  end if;

  update public.subscriptions
  set stripe_subscription_id =
        coalesce(p_stripe_subscription_id, stripe_subscription_id),
      stripe_customer_id =
        coalesce(p_stripe_customer_id, stripe_customer_id),
      billing_interval = coalesce(p_billing_interval, billing_interval),
      status = v_status,
      is_pilot = (v_status = 'pilot'),
      founding_board = founding_board or p_founding_board,
      current_period_end =
        coalesce(p_current_period_end, current_period_end),
      trial_end = coalesce(p_trial_end, trial_end)
  where id = v_row.id
  returning * into v_row;

  -- Keep the coarse mirror on associations in step, same transaction.
  update public.associations
  set subscription_status = v_status
  where id = v_row.association_id;

  perform public.log_audit(
    v_row.association_id, 'billing_status_synced', 'subscription', v_row.id,
    jsonb_build_object(
      'stripe_status', p_stripe_status,
      'status', v_status,
      'billing_interval', v_row.billing_interval,
      'founding_board', v_row.founding_board));

  return jsonb_build_object(
    'applied', true,
    'subscription_id', v_row.id,
    'association_id', v_row.association_id,
    'status', v_status);
end;
$$;

-- The webhook sync is service_role only — exactly the
-- apply_payment_transition rule: no signed-in user can drive it.
revoke execute on function
  public.set_subscription_from_stripe(
    text, text, text, uuid,
    public.billing_interval, timestamptz, timestamptz, boolean)
  from public, anon, authenticated;
grant execute on function
  public.set_subscription_from_stripe(
    text, text, text, uuid,
    public.billing_interval, timestamptz, timestamptz, boolean)
  to service_role;
