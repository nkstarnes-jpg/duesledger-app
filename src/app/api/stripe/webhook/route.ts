import { NextResponse } from "next/server";
import type Stripe from "stripe";
import {
  connectWebhookSecret,
  getStripe,
  platformWebhookSecret,
} from "@/lib/stripe/server";
import { createServiceClient } from "@/lib/supabase/service";
import { applyPaymentTransition, syncConnectStatus } from "@/lib/stripe/connect";
import {
  subscriptionInterval,
  subscriptionIsFounding,
  subscriptionPeriodEnd,
  subscriptionTrialEnd,
} from "@/lib/stripe/billing";
import { plainFailureReason } from "@/lib/stripe/failure-reasons";
import type { PaymentStatus } from "@/lib/types";

// Stripe webhook endpoint — two families share it:
//   Connect events (dues money; event.account set) → dispatch()
//   Platform events ($39 subscription; no account) → dispatchPlatform()
//
// Idempotency is layered, on purpose:
//   1. The raw event is recorded in stripe_events, whose primary key
//      IS the Stripe event id — the same delivery twice is stored once,
//      and an already-processed event short-circuits here.
//   2. Every status change goes through apply_payment_transition,
//      whose state machine treats a repeated transition as a no-op
//      verdict, and whose ledger posting is guarded by posted_at plus
//      unique indexes. Even if layer 1 were bypassed, a duplicate
//      webhook can never double-post to the ledger. (Both layers are
//      proven in tests/db/run-phase2.mjs.)
//
// The route uses the service-role client: Stripe is not a signed-in
// user, and stripe_events is service_role-only by design.

export const runtime = "nodejs";

async function markEvent(
  db: ReturnType<typeof createServiceClient>,
  eventId: string,
  status: "processed" | "ignored" | "failed",
  error?: string,
) {
  await db
    .from("stripe_events")
    .update({
      processing_status: status,
      processed_at: status === "failed" ? null : new Date().toISOString(),
      error: error ?? null,
    })
    .eq("id", eventId);
}

export async function POST(req: Request) {
  // Two webhook families share this route (the middleware exemption
  // already covers the path):
  //   Connect events — dues money on associations' own accounts,
  //     signed with STRIPE_CONNECT_WEBHOOK_SECRET, carry event.account.
  //   Platform events — the $39 subscription on DuesLedger's own
  //     account, signed with STRIPE_WEBHOOK_SECRET, no event.account.
  // Verification tries each configured secret; the family is then
  // decided by event.account, never by which secret happened to match.
  const secrets = [connectWebhookSecret(), platformWebhookSecret()].filter(
    (s): s is string => Boolean(s),
  );
  if (secrets.length === 0) {
    // Fixture mode: no keys, no signed webhooks. The pay screen's
    // clearly-labeled test buttons drive the same state machine.
    return NextResponse.json(
      { error: "Stripe webhooks are not configured (fixture mode)." },
      { status: 400 },
    );
  }

  const signature = req.headers.get("stripe-signature");
  if (!signature) {
    return NextResponse.json({ error: "Missing signature." }, { status: 400 });
  }

  const rawBody = await req.text();
  let event: Stripe.Event | null = null;
  for (const secret of secrets) {
    try {
      event = getStripe().webhooks.constructEvent(rawBody, signature, secret);
      break;
    } catch {
      // Try the next family's secret.
    }
  }
  if (!event) {
    return NextResponse.json({ error: "Invalid signature." }, { status: 400 });
  }

  const db = createServiceClient();
  const connectAccountId = event.account ?? null;

  // --- Layer 1: record the event once. -------------------------------------
  const { data: existing } = await db
    .from("stripe_events")
    .select("id, processing_status")
    .eq("id", event.id)
    .maybeSingle();

  if (existing && existing.processing_status === "processed") {
    return NextResponse.json({ received: true, duplicate: true });
  }
  if (existing && existing.processing_status === "ignored") {
    return NextResponse.json({ received: true, duplicate: true });
  }

  const object = event.data.object as unknown as Record<string, unknown>;
  const paymentIntentId =
    event.type.startsWith("payment_intent.")
      ? (object.id as string)
      : event.type === "charge.refunded"
        ? ((object.payment_intent as string | null) ?? null)
        : null;

  if (!existing) {
    const { error: insertError } = await db.from("stripe_events").insert({
      id: event.id,
      event_type: event.type,
      connect_account_id: connectAccountId,
      payment_intent_id: paymentIntentId,
      payload: event as unknown as Record<string, unknown>,
    });
    if (insertError) {
      // Lost a race with a parallel delivery of the same event — the
      // row exists now, which is all layer 1 needs.
      if (insertError.code !== "23505") {
        return NextResponse.json(
          { error: `recording event failed: ${insertError.message}` },
          { status: 500 },
        );
      }
    }
  }

  // --- Dispatch. ------------------------------------------------------------
  try {
    if (connectAccountId) {
      await dispatch(db, event, connectAccountId);
    } else {
      await dispatchPlatform(db, event);
    }
    return NextResponse.json({ received: true });
  } catch (e) {
    const message = e instanceof Error ? e.message : String(e);
    await markEvent(db, event.id, "failed", message);
    // 500 makes Stripe retry — the event row and the state machine
    // make the retry safe.
    return NextResponse.json({ error: message }, { status: 500 });
  }
}

async function findPayment(
  db: ReturnType<typeof createServiceClient>,
  opts: {
    paymentId?: string | null;
    paymentIntentId?: string | null;
    connectAccountId?: string | null;
  },
): Promise<{ id: string; status: PaymentStatus } | null> {
  if (opts.paymentId) {
    const { data } = await db
      .from("payments")
      .select("id, status")
      .eq("id", opts.paymentId)
      .maybeSingle();
    if (data) return data as { id: string; status: PaymentStatus };
  }
  if (opts.paymentIntentId) {
    let query = db
      .from("payments")
      .select("id, status")
      .eq("stripe_payment_intent_id", opts.paymentIntentId);
    if (opts.connectAccountId) {
      query = query.eq("stripe_connect_account_id", opts.connectAccountId);
    }
    const { data } = await query.maybeSingle();
    if (data) return data as { id: string; status: PaymentStatus };
  }
  return null;
}

async function dispatch(
  db: ReturnType<typeof createServiceClient>,
  event: Stripe.Event,
  connectAccountId: string | null,
) {
  switch (event.type) {
    case "payment_intent.processing":
    case "payment_intent.succeeded":
    case "payment_intent.canceled":
    case "payment_intent.payment_failed": {
      const intent = event.data.object as Stripe.PaymentIntent;
      const payment = await findPayment(db, {
        paymentId: intent.metadata?.payment_id,
        paymentIntentId: intent.id,
        connectAccountId,
      });
      if (!payment) {
        await markEvent(db, event.id, "ignored", "No matching payment row.");
        return;
      }

      if (event.type === "payment_intent.processing") {
        await applyPaymentTransition(db, payment.id, "processing", {
          stripeEventId: event.id,
        });
      } else if (event.type === "payment_intent.succeeded") {
        await applyPaymentTransition(db, payment.id, "succeeded", {
          stripeEventId: event.id,
        });
      } else if (event.type === "payment_intent.canceled") {
        await applyPaymentTransition(db, payment.id, "canceled", {
          stripeEventId: event.id,
        });
      } else {
        // payment_failed. For ACH, Stripe reports success first and
        // the bank's return days later as payment_failed on the same
        // intent — if the payment already succeeded, this is a RETURN
        // (money must be reversed out of the ledger); otherwise it is
        // a plain failure that never posted.
        const err = intent.last_payment_error;
        const code =
          (err as { code?: string } | null)?.code ??
          err?.decline_code ??
          null;
        const reason = plainFailureReason(
          code,
          err?.message ?? "The payment failed.",
        );
        const target: PaymentStatus =
          payment.status === "succeeded" ? "returned" : "failed";
        await applyPaymentTransition(db, payment.id, target, {
          failureCode: code,
          failureReason: reason,
          stripeEventId: event.id,
        });
      }
      return;
    }

    case "charge.refunded": {
      const charge = event.data.object as Stripe.Charge;
      const chargeIntentId =
        typeof charge.payment_intent === "string"
          ? charge.payment_intent
          : (charge.payment_intent?.id ?? null);
      const payment = await findPayment(db, {
        paymentIntentId: chargeIntentId,
        connectAccountId,
      });
      if (!payment) {
        await markEvent(db, event.id, "ignored", "No matching payment row.");
        return;
      }
      if (charge.amount_refunded < charge.amount) {
        // Phase 2 supports full refunds only; a partial refund is
        // flagged for the board to reconcile by hand rather than
        // silently mis-posted.
        await markEvent(
          db,
          event.id,
          "ignored",
          "Partial refund — Phase 2 reverses full refunds only; handle manually.",
        );
        return;
      }
      await applyPaymentTransition(db, payment.id, "refunded", {
        stripeEventId: event.id,
      });
      return;
    }

    case "checkout.session.completed": {
      const session = event.data.object as Stripe.Checkout.Session;

      // Autopay enrollment: a Checkout session in SETUP mode. The
      // owner saved a payment method for future dues; read the
      // finished SetupIntent and write (or refresh) the enrollment
      // row. The context rode in the session metadata at creation.
      // checkout.session.completed is one of the events the Connect
      // webhook destination already subscribes to — no new event
      // subscription is needed for this flow.
      if (session.mode === "setup" && session.metadata?.autopay_setup) {
        const setupIntentId =
          typeof session.setup_intent === "string"
            ? session.setup_intent
            : session.setup_intent?.id;
        if (!setupIntentId || !connectAccountId) {
          await markEvent(db, event.id, "ignored", "Setup session without a SetupIntent.");
          return;
        }
        const stripe = getStripe();
        const intent = await stripe.setupIntents.retrieve(
          setupIntentId,
          {},
          { stripeAccount: connectAccountId },
        );
        const paymentMethodId =
          typeof intent.payment_method === "string"
            ? intent.payment_method
            : intent.payment_method?.id;
        const customerId =
          typeof session.customer === "string"
            ? session.customer
            : session.customer?.id;
        const md = session.metadata;
        if (
          intent.status !== "succeeded" ||
          !paymentMethodId ||
          !customerId ||
          !md.association_id ||
          !md.unit_id ||
          !md.owner_id
        ) {
          await markEvent(db, event.id, "ignored", "Setup did not complete cleanly.");
          return;
        }
        const method = md.method === "card" ? "card" : "ach";
        // Refresh-in-place if this unit already has a live
        // enrollment (the owner replaced their bank account);
        // otherwise insert. The partial unique index
        // (one active enrollment per unit) is the backstop.
        const { data: prior } = await db
          .from("autopay_enrollments")
          .select("id")
          .eq("unit_id", md.unit_id)
          .in("status", ["active", "paused"])
          .order("created_at", { ascending: false })
          .limit(1)
          .maybeSingle();
        if (prior) {
          await db
            .from("autopay_enrollments")
            .update({
              stripe_customer_id: customerId,
              stripe_payment_method_id: paymentMethodId,
              method,
              status: "active",
              consent_at: new Date().toISOString(),
            })
            .eq("id", prior.id);
        } else {
          const { error: enrollError } = await db
            .from("autopay_enrollments")
            .insert({
              association_id: md.association_id,
              unit_id: md.unit_id,
              owner_id: md.owner_id,
              stripe_customer_id: customerId,
              stripe_payment_method_id: paymentMethodId,
              method,
              status: "active",
            });
          if (enrollError) throw new Error(enrollError.message);
        }
        await markEvent(db, event.id, "processed");
        return;
      }

      const paymentId = session.metadata?.payment_id;
      if (paymentId && typeof session.payment_intent === "string") {
        // Link the Checkout session to its PaymentIntent so later
        // payment_intent.* events resolve to this payment row.
        await db
          .from("payments")
          .update({
            stripe_payment_intent_id: session.payment_intent,
            stripe_checkout_session_id: session.id,
          })
          .eq("id", paymentId)
          .is("stripe_payment_intent_id", null);
      }
      await markEvent(db, event.id, "processed");
      return;
    }

    case "account.updated": {
      if (connectAccountId) {
        const { data: assoc } = await db
          .from("associations")
          .select("id")
          .eq("stripe_connect_account_id", connectAccountId)
          .maybeSingle();
        if (assoc) {
          await syncConnectStatus(db, assoc.id as string, connectAccountId);
        }
      }
      await markEvent(db, event.id, "processed");
      return;
    }

    default:
      await markEvent(db, event.id, "ignored");
  }
}

// --- Platform billing dispatch (Stage 2). -----------------------------------
//
// The $39 subscription lives on DuesLedger's own Stripe account, so its
// events carry no event.account. All state changes funnel into the
// service-only set_subscription_from_stripe RPC, which maps Stripe's
// status onto the subscription_status enum and mirrors it onto
// associations.subscription_status. Unknown subscriptions are ignored
// (recorded, never an error): the platform account can carry objects
// this app did not create.

async function syncSubscription(
  db: ReturnType<typeof createServiceClient>,
  event: Stripe.Event,
  sub: Stripe.Subscription,
  statusOverride?: string,
) {
  const { data, error } = await db.rpc("set_subscription_from_stripe", {
    p_stripe_status: statusOverride ?? sub.status,
    p_stripe_subscription_id: sub.id,
    p_stripe_customer_id:
      typeof sub.customer === "string" ? sub.customer : sub.customer.id,
    p_association_id: sub.metadata?.association_id ?? null,
    p_billing_interval: subscriptionInterval(sub),
    p_current_period_end: subscriptionPeriodEnd(sub),
    p_trial_end: subscriptionTrialEnd(sub),
    p_founding_board: subscriptionIsFounding(sub),
  });
  if (error) {
    throw new Error(`set_subscription_from_stripe failed: ${error.message}`);
  }
  const verdict = data as { applied?: boolean } | null;
  await markEvent(
    db,
    event.id,
    verdict?.applied ? "processed" : "ignored",
    verdict?.applied ? undefined : "No matching subscription row.",
  );
}

async function dispatchPlatform(
  db: ReturnType<typeof createServiceClient>,
  event: Stripe.Event,
) {
  switch (event.type) {
    case "customer.subscription.created":
    case "customer.subscription.updated":
    case "customer.subscription.deleted": {
      const sub = event.data.object as Stripe.Subscription;
      await syncSubscription(
        db,
        event,
        sub,
        event.type === "customer.subscription.deleted"
          ? "canceled"
          : undefined,
      );
      return;
    }

    case "invoice.paid":
    case "invoice.payment_failed": {
      const invoice = event.data.object as Stripe.Invoice;
      const subId =
        (invoice as unknown as { subscription?: string | null })
          .subscription ??
        (invoice as unknown as {
          parent?: { subscription_details?: { subscription?: string } };
        }).parent?.subscription_details?.subscription ??
        null;
      if (!subId) {
        await markEvent(db, event.id, "ignored", "Invoice has no subscription.");
        return;
      }
      const { data: row } = await db
        .from("subscriptions")
        .select("stripe_customer_id")
        .eq("stripe_subscription_id", subId)
        .maybeSingle();
      if (!row) {
        await markEvent(db, event.id, "ignored", "No matching subscription row.");
        return;
      }
      // Fetch the subscription itself so the sync carries the full
      // current state, with the invoice outcome as the status signal:
      // a paid invoice confirms active; a failed one means past_due.
      const sub = await getStripe().subscriptions.retrieve(subId);
      await syncSubscription(
        db,
        event,
        sub,
        event.type === "invoice.payment_failed"
          ? "past_due"
          : sub.status === "trialing"
            ? "trialing"
            : "active",
      );
      return;
    }

    case "checkout.session.completed": {
      // Platform checkout for a subscription: the subscription events
      // carry the state; this one only needs recording. A session with
      // a payment_id in metadata belongs to the Connect dues flow and
      // never arrives here (it carries event.account) — but if one
      // ever did, it is ignored rather than mishandled.
      await markEvent(db, event.id, "processed");
      return;
    }

    default:
      await markEvent(db, event.id, "ignored");
  }
}
