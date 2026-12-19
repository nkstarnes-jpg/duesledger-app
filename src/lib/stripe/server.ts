import Stripe from "stripe";

// Stripe client + mode detection.
//
// Two modes, decided by the environment — never by a code change:
//
//   LIVE (test-mode keys): STRIPE_SECRET_KEY is set (sk_test_… during
//   development; sk_live_… only when the owner approves go-live).
//   Payments run through real Stripe test-mode objects, Checkout, and
//   signed webhooks.
//
//   FIXTURE: no secret key (or DUESLEDGER_FIXTURE_MODE=1). The app
//   builds and runs fully offline: the pay screen shows the same fee
//   quotes, and test buttons drive the same database state machine the
//   webhook drives, so the whole money path can be exercised and
//   proven without a Stripe account. Fixture mode must never be how a
//   real association collects real money — going live means setting
//   the keys, nothing else changes.

let cached: Stripe | null = null;

export function stripeConfigured(): boolean {
  return Boolean(process.env.STRIPE_SECRET_KEY);
}

export function fixtureMode(): boolean {
  return (
    process.env.DUESLEDGER_FIXTURE_MODE === "1" || !stripeConfigured()
  );
}

export function getStripe(): Stripe {
  const key = process.env.STRIPE_SECRET_KEY;
  if (!key) {
    throw new Error(
      "STRIPE_SECRET_KEY is not set — Stripe calls are unavailable in fixture mode.",
    );
  }
  if (!cached) {
    cached = new Stripe(key, { typescript: true });
  }
  return cached;
}

export function webhookSecret(): string | null {
  return (
    process.env.STRIPE_CONNECT_WEBHOOK_SECRET ??
    process.env.STRIPE_WEBHOOK_SECRET ??
    null
  );
}

/** Secret of the Connect-events webhook endpoint (dues money). */
export function connectWebhookSecret(): string | null {
  return process.env.STRIPE_CONNECT_WEBHOOK_SECRET ?? null;
}

/**
 * Secret of the platform-account ("Your account") webhook endpoint —
 * the $39 subscription events. The webhook route tries each configured
 * secret; whichever verifies decides which event family the delivery
 * belongs to, and event.account provides a second, independent check.
 */
export function platformWebhookSecret(): string | null {
  return process.env.STRIPE_WEBHOOK_SECRET ?? null;
}
