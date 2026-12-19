import type Stripe from "stripe";
import type { SupabaseClient } from "@supabase/supabase-js";
import { getStripe, stripeConfigured } from "./server";
import type { BillingInterval } from "@/lib/types";

// DuesLedger's OWN $39/mo platform billing (Stage 2).
//
// Boards pay Camfront LLC on the PLATFORM Stripe account. This is a
// completely separate money path from dues collection: dues are direct
// charges on each association's own Connect account (see connect.ts)
// and never touch this code, and no application fee is ever taken from
// dues. The only money here is the $39 subscription.
//
// Inert-by-default rule (same as Connect): with no STRIPE_SECRET_KEY —
// or without the two price ids — every entry point reports
// "not configured" and the billing page renders its pilot copy with no
// live buttons. Setting the env vars is the whole go-live step:
//
//   STRIPE_PRICE_ID_MONTHLY   price for the $39/mo plan
//   STRIPE_PRICE_ID_ANNUAL    price for the $468/yr plan
//   STRIPE_WEBHOOK_SECRET     platform ("Your account") webhook secret,
//                             used by /api/stripe/webhook for the
//                             subscription events below
//
// Founding Boards: the promotion code FOUNDINGBOARD (coupon
// "founding-board": 100% off for 3 months) plus a 30-day trial on the
// founding checkout path, so a pilot board runs at $0 until it converts.
// A founder applies it two ways, both documented on the billing page:
// type FOUNDINGBOARD in the promo-code field at Stripe Checkout, or use
// the page's "Founding Board" checkout button, which applies the code
// and the trial automatically.

type Db = SupabaseClient;

export const FOUNDING_COUPON_ID = "founding-board";
export const FOUNDING_PROMOTION_CODE = "FOUNDINGBOARD";
export const FOUNDING_TRIAL_DAYS = 30;

export function billingPriceId(interval: BillingInterval): string | null {
  return interval === "annual"
    ? (process.env.STRIPE_PRICE_ID_ANNUAL ?? null)
    : (process.env.STRIPE_PRICE_ID_MONTHLY ?? null);
}

/** Live billing requires the secret key AND both plan prices. */
export function billingConfigured(): boolean {
  return (
    stripeConfigured() &&
    Boolean(billingPriceId("monthly")) &&
    Boolean(billingPriceId("annual"))
  );
}

/**
 * Ensure the Founding Board coupon + promotion code exist on the
 * platform account. Idempotent: existing objects are reused, never
 * recreated (a promotion code string can only ever exist once).
 */
export async function ensureFoundingPromotion(
  stripe: Stripe,
): Promise<Stripe.PromotionCode> {
  const existing = await stripe.promotionCodes.list({
    code: FOUNDING_PROMOTION_CODE,
    limit: 1,
  });
  if (existing.data.length > 0) return existing.data[0];

  try {
    await stripe.coupons.retrieve(FOUNDING_COUPON_ID);
  } catch {
    await stripe.coupons.create({
      id: FOUNDING_COUPON_ID,
      percent_off: 100,
      duration: "repeating",
      duration_in_months: 3,
      name: "Founding Board — first 3 months free",
      metadata: { product: "duesledger" },
    });
  }
  return stripe.promotionCodes.create({
    coupon: FOUNDING_COUPON_ID,
    code: FOUNDING_PROMOTION_CODE,
    metadata: { product: "duesledger" },
  });
}

/**
 * Create the platform Stripe customer for an association and link it in
 * the database (board-gated RPC — call with the board member's client).
 */
export async function createBillingCustomer(
  db: Db,
  association: { id: string; legal_name: string; display_name: string },
  contactEmail: string | null,
): Promise<string> {
  const stripe = getStripe();
  const customer = await stripe.customers.create({
    name: association.display_name || association.legal_name,
    email: contactEmail ?? undefined,
    metadata: { association_id: association.id, product: "duesledger" },
  });
  const { error } = await db.rpc("link_stripe_customer", {
    p_association_id: association.id,
    p_stripe_customer_id: customer.id,
  });
  if (error) {
    throw new Error(`linking Stripe customer failed: ${error.message}`);
  }
  return customer.id;
}

/**
 * Hosted Checkout for the $39 subscription. Monthly leaves Stripe's
 * default payment methods; the annual plan offers ACH first (the
 * annual rail) with card as fallback. Payment details are collected by
 * Stripe — this app never builds a card form.
 */
export async function createBillingCheckout(
  opts: {
    customerId: string;
    associationId: string;
    interval: BillingInterval;
    founding: boolean;
    baseUrl: string;
  },
): Promise<string> {
  const stripe = getStripe();
  const price = billingPriceId(opts.interval);
  if (!price) {
    throw new Error(
      `No Stripe price configured for the ${opts.interval} plan.`,
    );
  }

  const params: Stripe.Checkout.SessionCreateParams = {
    mode: "subscription",
    customer: opts.customerId,
    line_items: [{ price, quantity: 1 }],
    metadata: { association_id: opts.associationId, product: "duesledger" },
    subscription_data: {
      metadata: {
        association_id: opts.associationId,
        product: "duesledger",
      },
    },
    success_url: `${opts.baseUrl}/a/${opts.associationId}/billing?billing=success`,
    cancel_url: `${opts.baseUrl}/a/${opts.associationId}/billing?billing=cancelled`,
  };

  if (opts.interval === "annual") {
    params.payment_method_types = ["us_bank_account", "card"];
  }

  if (opts.founding) {
    // discounts and allow_promotion_codes are mutually exclusive in
    // Stripe — the founding path applies the code directly and adds
    // the trial; the regular path lets any board type a code instead.
    const promo = await ensureFoundingPromotion(stripe);
    params.discounts = [{ promotion_code: promo.id }];
    params.subscription_data = {
      ...params.subscription_data,
      trial_period_days: FOUNDING_TRIAL_DAYS,
    };
  } else {
    params.allow_promotion_codes = true;
  }

  const session = await stripe.checkout.sessions.create(params);
  if (!session.url) throw new Error("Stripe did not return a checkout URL.");
  return session.url;
}

/** Hosted Stripe customer portal — payment method + invoices, no card forms here. */
export async function createBillingPortalSession(
  customerId: string,
  baseUrl: string,
  associationId: string,
): Promise<string> {
  const stripe = getStripe();
  const session = await stripe.billingPortal.sessions.create({
    customer: customerId,
    return_url: `${baseUrl}/a/${associationId}/billing`,
  });
  return session.url;
}

/** Defensive period-end read: newer Stripe API versions moved it onto items. */
export function subscriptionPeriodEnd(sub: Stripe.Subscription): string | null {
  const raw = sub as unknown as {
    current_period_end?: number;
    items?: { data?: Array<{ current_period_end?: number }> };
    trial_end?: number | null;
  };
  const seconds =
    raw.current_period_end ?? raw.items?.data?.[0]?.current_period_end ?? null;
  return seconds ? new Date(seconds * 1000).toISOString() : null;
}

export function subscriptionTrialEnd(sub: Stripe.Subscription): string | null {
  return sub.trial_end ? new Date(sub.trial_end * 1000).toISOString() : null;
}

export function subscriptionInterval(
  sub: Stripe.Subscription,
): BillingInterval | null {
  const interval = sub.items?.data?.[0]?.price?.recurring?.interval;
  if (interval === "year") return "annual";
  if (interval === "month") return "monthly";
  return null;
}

/** True when the subscription's active discount is the Founding Board coupon. */
export function subscriptionIsFounding(sub: Stripe.Subscription): boolean {
  const discount = (sub as unknown as { discount?: unknown }).discount as
    | { coupon?: { id?: string } }
    | null
    | undefined;
  return discount?.coupon?.id === FOUNDING_COUPON_ID;
}
