"use server";

import { headers } from "next/headers";
import { redirect } from "next/navigation";
import { createClient } from "@/lib/supabase/server";
import { getBoardMembership } from "@/lib/associations";
import {
  billingConfigured,
  createBillingCheckout,
  createBillingCustomer,
  createBillingPortalSession,
} from "@/lib/stripe/billing";
import type { BillingInterval, Subscription } from "@/lib/types";

// $39/mo platform billing actions (Stage 2). Everything money-shaped
// happens on Stripe-hosted pages: Checkout collects the payment method,
// the customer portal manages it afterwards. This app never renders a
// card form and never sees card numbers.

async function requireBoard(associationId: string) {
  const membership = await getBoardMembership(associationId);
  if (!membership) {
    redirect(
      `/a/${associationId}/billing?error=` +
        encodeURIComponent("Only board members can manage billing."),
    );
  }
  return membership;
}

function back(
  associationId: string,
  key: "error" | "notice",
  message: string,
): never {
  redirect(
    `/a/${associationId}/billing?${key}=` + encodeURIComponent(message),
  );
}

async function baseUrl(): Promise<string> {
  if (process.env.NEXT_PUBLIC_APP_URL) return process.env.NEXT_PUBLIC_APP_URL;
  const h = await headers();
  const host = h.get("host") ?? "localhost:3000";
  const proto = host.startsWith("localhost") ? "http" : "https";
  return `${proto}://${host}`;
}

async function getSubscription(
  associationId: string,
): Promise<Subscription | null> {
  const supabase = await createClient();
  const { data } = await supabase
    .from("subscriptions")
    .select(
      "id, association_id, stripe_customer_id, stripe_subscription_id, plan, billing_interval, status, is_pilot, founding_board, current_period_end, trial_end, created_at, updated_at",
    )
    .eq("association_id", associationId)
    .maybeSingle();
  return (data as Subscription | null) ?? null;
}

/** Get (creating on first use) the association's platform Stripe customer. */
async function ensureCustomer(associationId: string): Promise<string> {
  const existing = await getSubscription(associationId);
  if (existing?.stripe_customer_id) return existing.stripe_customer_id;

  const supabase = await createClient();
  const { data: association } = await supabase
    .from("associations")
    .select("id, legal_name, display_name")
    .eq("id", associationId)
    .maybeSingle();
  if (!association) back(associationId, "error", "Association not found.");
  const {
    data: { user },
  } = await supabase.auth.getUser();

  // The link RPC is board-gated on the caller's session, so the user
  // client is the right handle here (unlike Connect's direct updates).
  return createBillingCustomer(
    supabase,
    association as { id: string; legal_name: string; display_name: string },
    user?.email ?? null,
  );
}

export async function startBillingCheckout(
  associationId: string,
  formData: FormData,
) {
  await requireBoard(associationId);
  if (!billingConfigured()) {
    back(
      associationId,
      "error",
      "Billing isn't switched on for this install yet — pilot associations run free until it is. (Set STRIPE_SECRET_KEY and the two plan price ids to enable it.)",
    );
  }
  const interval: BillingInterval =
    formData.get("interval") === "annual" ? "annual" : "monthly";
  const founding = formData.get("founding") === "1";

  const customerId = await ensureCustomer(associationId);
  const url = await createBillingCheckout({
    customerId,
    associationId,
    interval,
    founding,
    baseUrl: await baseUrl(),
  });
  redirect(url);
}

export async function openBillingPortal(associationId: string) {
  await requireBoard(associationId);
  if (!billingConfigured()) {
    back(
      associationId,
      "error",
      "Billing isn't switched on for this install yet — there is no Stripe portal to open.",
    );
  }
  const subscription = await getSubscription(associationId);
  if (!subscription?.stripe_customer_id) {
    back(
      associationId,
      "notice",
      "Start a subscription first — the billing portal opens once Stripe has your payment details.",
    );
  }
  const url = await createBillingPortalSession(
    subscription.stripe_customer_id,
    await baseUrl(),
    associationId,
  );
  redirect(url);
}
