import type Stripe from "stripe";
import type { SupabaseClient } from "@supabase/supabase-js";
import { getStripe } from "./server";
import type { PaymentStatus } from "@/lib/types";

// Stripe Connect plumbing.
//
// Money rule (product bright line): the ASSOCIATION is the merchant of
// record. Every charge is a DIRECT charge on the association's own
// connected account — funds settle to the association's bank, never to
// a DuesLedger account. DuesLedger's $39/mo is a separate platform
// subscription (Phase 3), never skimmed from dues. No application_fee
// is ever set on dues payments.

type Db = SupabaseClient;

/** Create the association's Express connected account and store its id. */
export async function createConnectAccount(
  db: Db,
  association: {
    id: string;
    legal_name: string;
    display_name: string;
    city: string | null;
    state: string | null;
  },
  contactEmail: string | null,
): Promise<string> {
  const stripe = getStripe();
  // No legacy `type` field: this platform runs Stripe Managed Risk
  // (Stripe is the losses collector, per the Dec 19 Connect setup),
  // and Stripe rejects v1 `type: "express"` account creation under
  // that model ("You tried to create an Accounts v1 connected account
  // using the legacy `type` field with your platform as the losses
  // collector" — production crash, Dec 19, digest 3288252921).
  // Controller properties are the v1 equivalent of the Accounts v2
  // responsibilities shape Stripe's error prescribes: Stripe bears
  // losses, Express dashboard, Stripe collects requirements (hosted
  // onboarding). The fees collector is left to the platform's
  // Managed Risk defaults — the pinned SDK's types predate
  // fees.payer: "stripe" in v1, and the platform was configured
  // Stripe-collects on Dec 19.
  const account = await stripe.accounts.create({
    country: "US",
    email: contactEmail ?? undefined,
    business_profile: {
      name: association.display_name || association.legal_name,
    },
    controller: {
      losses: { payments: "stripe" },
      stripe_dashboard: { type: "express" },
      requirement_collection: "stripe",
    },
    capabilities: {
      card_payments: { requested: true },
      transfers: { requested: true },
      us_bank_account_ach_payments: { requested: true },
    },
    metadata: { association_id: association.id, product: "duesledger" },
  });

  const { error } = await db
    .from("associations")
    .update({
      stripe_connect_account_id: account.id,
      stripe_onboarding_status: "pending",
    })
    .eq("id", association.id);
  if (error) throw new Error(`storing Connect account failed: ${error.message}`);
  return account.id;
}

/** A fresh Express onboarding link (links expire — mint one per click). */
export async function createOnboardingLink(
  connectAccountId: string,
  baseUrl: string,
  associationId: string,
): Promise<string> {
  const stripe = getStripe();
  const link = await stripe.accountLinks.create({
    account: connectAccountId,
    type: "account_onboarding",
    refresh_url: `${baseUrl}/a/${associationId}/payments?connect=refresh`,
    return_url: `${baseUrl}/a/${associationId}/payments?connect=returned`,
  });
  return link.url;
}

/** An Express dashboard link so the board can see payouts in Stripe. */
export async function createDashboardLink(
  connectAccountId: string,
): Promise<string> {
  const stripe = getStripe();
  const link = await stripe.accounts.createLoginLink(connectAccountId);
  return link.url;
}

export type OnboardingStatus = "not_started" | "pending" | "active" | "restricted";

/** Read the account back from Stripe and mirror its status locally. */
export async function syncConnectStatus(
  db: Db,
  associationId: string,
  connectAccountId: string,
): Promise<OnboardingStatus> {
  const stripe = getStripe();
  const account = await stripe.accounts.retrieve(connectAccountId);

  let status: OnboardingStatus = "pending";
  if (account.charges_enabled && account.payouts_enabled) {
    status = "active";
  } else if (
    account.requirements?.disabled_reason ||
    (account.requirements?.past_due && account.requirements.past_due.length > 0)
  ) {
    status = "restricted";
  }

  const { error } = await db
    .from("associations")
    .update({ stripe_onboarding_status: status })
    .eq("id", associationId);
  if (error) throw new Error(`syncing Connect status failed: ${error.message}`);
  return status;
}

// ---------------------------------------------------------------------------
// Payments
// ---------------------------------------------------------------------------

/**
 * Apply a payment state transition through the database state machine
 * (public.apply_payment_transition). Every path that changes a
 * payment's status — webhook, fixture simulation, autopay — goes
 * through this one function, so idempotency lives in exactly one
 * place and is proven by the database tests.
 */
export async function applyPaymentTransition(
  db: Db,
  paymentId: string,
  status: PaymentStatus,
  opts: {
    failureCode?: string | null;
    failureReason?: string | null;
    stripeEventId?: string | null;
  } = {},
): Promise<Record<string, unknown>> {
  const { data, error } = await db.rpc("apply_payment_transition", {
    p_payment_id: paymentId,
    p_new_status: status,
    p_failure_code: opts.failureCode ?? null,
    p_failure_reason: opts.failureReason ?? null,
    p_stripe_event_id: opts.stripeEventId ?? null,
  });
  if (error) {
    throw new Error(`apply_payment_transition failed: ${error.message}`);
  }
  return data as Record<string, unknown>;
}

/**
 * Create a hosted Checkout session ON the association's connected
 * account for a payment row created by create_owner_payment. Dues and
 * the processing fee are separate line items — the payer sees exactly
 * what the fee is, matching the disclosure stored on the payment row.
 */
export async function createCheckoutSessionForPayment(
  payment: {
    id: string;
    association_id: string;
    unit_id: string;
    method: "ach" | "card";
  },
  amounts: { duesCents: number; feeCents: number },
  connectAccountId: string,
  baseUrl: string,
  unitLabel: string,
): Promise<Stripe.Checkout.Session> {
  const stripe = getStripe();
  const session = await stripe.checkout.sessions.create(
    {
      mode: "payment",
      payment_method_types:
        payment.method === "card" ? ["card"] : ["us_bank_account"],
      line_items: [
        {
          quantity: 1,
          price_data: {
            currency: "usd",
            unit_amount: amounts.duesCents,
            product_data: {
              name: `Dues payment — Unit ${unitLabel}`,
            },
          },
        },
        {
          quantity: 1,
          price_data: {
            currency: "usd",
            unit_amount: amounts.feeCents,
            product_data: {
              name: "Processing fee (Stripe, charged at cost — no markup)",
            },
          },
        },
      ],
      metadata: {
        payment_id: payment.id,
        association_id: payment.association_id,
        unit_id: payment.unit_id,
        product: "duesledger",
      },
      success_url: `${baseUrl}/a/${payment.association_id}/pay?paid=1`,
      cancel_url: `${baseUrl}/a/${payment.association_id}/pay?canceled=1`,
    },
    { stripeAccount: connectAccountId },
  );
  return session;
}

/**
 * Collect a saved payment method for autopay (SetupIntent on the
 * connected account). The owner completes it in the Phase 4 portal
 * with Stripe Elements; the ids land on autopay_enrollments.
 */
export async function createAutopaySetupIntent(
  connectAccountId: string,
  customerId: string,
): Promise<Stripe.SetupIntent> {
  const stripe = getStripe();
  return stripe.setupIntents.create(
    {
      customer: customerId,
      payment_method_types: ["us_bank_account", "card"],
      usage: "off_session",
    },
    { stripeAccount: connectAccountId },
  );
}

/**
 * Start live autopay enrollment: a Stripe Checkout session in SETUP
 * mode on the association's connected account. The owner enters their
 * bank details on Stripe's hosted page (we never see or store them);
 * when the session completes, the already-subscribed
 * checkout.session.completed webhook reads the finished SetupIntent
 * and writes the autopay_enrollments row. The enrollment context
 * rides in metadata on BOTH the session and the SetupIntent, so the
 * webhook can rebuild the row from either object.
 */
export async function createAutopaySetupSession(
  connectAccountId: string,
  customerId: string,
  context: {
    associationId: string;
    unitId: string;
    ownerId: string;
    method: "ach" | "card";
    cardsEnabled: boolean;
  },
  baseUrl: string,
): Promise<Stripe.Checkout.Session> {
  const stripe = getStripe();
  const metadata = {
    product: "duesledger",
    autopay_setup: "1",
    association_id: context.associationId,
    unit_id: context.unitId,
    owner_id: context.ownerId,
    method: context.method,
  };
  return stripe.checkout.sessions.create(
    {
      mode: "setup",
      customer: customerId,
      payment_method_types:
        context.method === "card" && context.cardsEnabled
          ? ["card"]
          : ["us_bank_account"],
      setup_intent_data: { metadata },
      metadata,
      success_url: `${baseUrl}/a/${context.associationId}/pay?autopay=on`,
      cancel_url: `${baseUrl}/a/${context.associationId}/pay?autopay=canceled`,
    },
    { stripeAccount: connectAccountId },
  );
}

/** Create (or reuse) a Stripe customer for an owner on the connected account. */
export async function ensureStripeCustomer(
  connectAccountId: string,
  owner: { display_name: string; email: string | null },
  unitId: string,
): Promise<string> {
  const stripe = getStripe();
  const existing = await stripe.customers.list(
    { limit: 100 },
    { stripeAccount: connectAccountId },
  );
  const match = existing.data.find((c) => c.metadata?.unit_id === unitId);
  if (match) return match.id;
  const customer = await stripe.customers.create(
    {
      name: owner.display_name,
      email: owner.email ?? undefined,
      metadata: { unit_id: unitId, product: "duesledger" },
    },
    { stripeAccount: connectAccountId },
  );
  return customer.id;
}

/**
 * Run one autopay charge for an enrollment: an off-session
 * PaymentIntent on the association's connected account. The webhook
 * remains the source of truth for the final state; this also applies
 * the immediate status so the board sees movement right away.
 */
export async function chargeAutopayEnrollment(
  enrollment: {
    id: string;
    stripe_customer_id: string;
    stripe_payment_method_id: string;
    method: string;
  },
  payment: { id: string },
  totalCents: number,
  connectAccountId: string,
  description: string,
): Promise<Stripe.PaymentIntent> {
  const stripe = getStripe();
  const intent = await stripe.paymentIntents.create(
    {
      amount: totalCents,
      currency: "usd",
      customer: enrollment.stripe_customer_id,
      payment_method: enrollment.stripe_payment_method_id,
      off_session: true,
      confirm: true,
      description,
      metadata: {
        payment_id: payment.id,
        autopay_enrollment_id: enrollment.id,
        product: "duesledger",
      },
    },
    { stripeAccount: connectAccountId },
  );
  return intent;
}
