"use server";

import { headers } from "next/headers";
import { revalidatePath } from "next/cache";
import { redirect } from "next/navigation";
import { createClient } from "@/lib/supabase/server";
import { createServiceClient } from "@/lib/supabase/service";
import { fixtureMode } from "@/lib/stripe/server";
import { runAutopayForAssociation } from "@/lib/autopay";
import { getBoardMembership } from "@/lib/associations";
import {
  applyPaymentTransition,
  createConnectAccount,
  createDashboardLink,
  createOnboardingLink,
  syncConnectStatus,
} from "@/lib/stripe/connect";
import type { AssociationPayments } from "@/lib/types";

async function requireBoard(associationId: string) {
  const membership = await getBoardMembership(associationId);
  if (!membership) {
    redirect(
      `/a/${associationId}/payments?error=` +
        encodeURIComponent("Only board members can manage payments."),
    );
  }
  return membership;
}

function back(
  associationId: string,
  key: "error" | "notice",
  message: string,
): never {
  redirect(`/a/${associationId}/payments?${key}=` + encodeURIComponent(message));
}

async function baseUrl(): Promise<string> {
  if (process.env.NEXT_PUBLIC_APP_URL) return process.env.NEXT_PUBLIC_APP_URL;
  const h = await headers();
  const host = h.get("host") ?? "localhost:3000";
  const proto = host.startsWith("localhost") ? "http" : "https";
  return `${proto}://${host}`;
}

async function getAssociationPayments(
  associationId: string,
): Promise<AssociationPayments | null> {
  const supabase = await createClient();
  const { data } = await supabase
    .from("associations")
    .select(
      "id, legal_name, display_name, association_type, address_line, city, state, zip, unit_count, fiscal_year_start_month, subscription_status, created_at, stripe_connect_account_id, stripe_onboarding_status, cards_enabled",
    )
    .eq("id", associationId)
    .maybeSingle();
  return (data as AssociationPayments | null) ?? null;
}

// Association row updates (Connect id, onboarding status, cards flag)
// go through the service-role client: Phase 1 deliberately gives the
// authenticated role no UPDATE policy on associations. Every action
// here verifies board membership first.

export async function startOnboarding(associationId: string) {
  await requireBoard(associationId);
  if (fixtureMode()) {
    back(
      associationId,
      "error",
      "Stripe is not configured on this install (fixture mode), so there is no live onboarding yet. Set the Stripe test keys to enable it — see the app README's go-live list.",
    );
  }
  const association = await getAssociationPayments(associationId);
  if (!association) back(associationId, "error", "Association not found.");

  const service = createServiceClient();
  let accountId = association.stripe_connect_account_id;
  // Stripe rejections land back on this page as a readable error,
  // never a naked 500 (the Dec 19 managed-risk rejection crashed the
  // page with only a digest). redirect() stays outside the try —
  // Next's redirect works by throwing.
  let url: string;
  try {
    if (!accountId) {
      const supabase = await createClient();
      const {
        data: { user },
      } = await supabase.auth.getUser();
      accountId = await createConnectAccount(
        service,
        association,
        user?.email ?? null,
      );
    }
    url = await createOnboardingLink(accountId, await baseUrl(), associationId);
  } catch (e) {
    back(
      associationId,
      "error",
      `Stripe could not start onboarding: ${e instanceof Error ? e.message : String(e)}`,
    );
  }
  redirect(url);
}

export async function refreshConnectStatus(associationId: string) {
  await requireBoard(associationId);
  const association = await getAssociationPayments(associationId);
  if (!association?.stripe_connect_account_id) {
    back(associationId, "error", "No Stripe account yet — start onboarding first.");
  }
  if (fixtureMode()) {
    back(
      associationId,
      "error",
      "Stripe is not configured on this install (fixture mode); status cannot be refreshed.",
    );
  }
  const status = await syncConnectStatus(
    createServiceClient(),
    associationId,
    association.stripe_connect_account_id,
  );
  revalidatePath(`/a/${associationId}/payments`);
  back(associationId, "notice", `Stripe connection status: ${status}.`);
}

export async function openStripeDashboard(associationId: string) {
  await requireBoard(associationId);
  const association = await getAssociationPayments(associationId);
  if (!association?.stripe_connect_account_id) {
    back(associationId, "error", "No Stripe account yet — start onboarding first.");
  }
  if (fixtureMode()) {
    back(associationId, "error", "Stripe is not configured on this install (fixture mode).");
  }
  const url = await createDashboardLink(association.stripe_connect_account_id);
  redirect(url);
}

export async function setCardsEnabled(associationId: string, formData: FormData) {
  await requireBoard(associationId);
  const enabled = formData.get("cards_enabled") === "on";
  const service = createServiceClient();
  const { error } = await service
    .from("associations")
    .update({ cards_enabled: enabled })
    .eq("id", associationId);
  if (error) back(associationId, "error", error.message);
  revalidatePath(`/a/${associationId}/payments`);
  back(
    associationId,
    "notice",
    enabled
      ? "Card payments are ON. Owners will see the card fee disclosed before they pay."
      : "Card payments are OFF. Owners pay by bank transfer (ACH).",
  );
}

export async function runReconciliation(associationId: string) {
  await requireBoard(associationId);
  const supabase = await createClient();
  const { data, error } = await supabase.rpc("run_reconciliation", {
    p_association_id: associationId,
  });
  if (error) back(associationId, "error", error.message);
  const r = data as { status: string; mirror_total: number; ledger_total: number; difference: number };
  revalidatePath(`/a/${associationId}/payments`);
  back(
    associationId,
    r.status === "matched" ? "notice" : "error",
    r.status === "matched"
      ? `Reconciliation matched: Stripe-side total $${r.mirror_total.toFixed(2)} = ledger total $${r.ledger_total.toFixed(2)}.`
      : `Reconciliation MISMATCH: Stripe-side $${r.mirror_total.toFixed(2)} vs ledger $${r.ledger_total.toFixed(2)} (difference $${r.difference.toFixed(2)}). See the run details below — do not ignore this.`,
  );
}

export async function recordManualPayment(
  associationId: string,
  formData: FormData,
) {
  await requireBoard(associationId);
  const unitId = String(formData.get("unit_id") ?? "");
  const chargeId = String(formData.get("charge_id") ?? "") || null;
  const method = String(formData.get("method") ?? "check");
  const amount = Number(String(formData.get("amount") ?? "").replace(/[$,]/g, ""));
  const memo = String(formData.get("memo") ?? "").trim();
  const checkNumber = String(formData.get("check_number") ?? "").trim() || null;
  if (!unitId || !(amount > 0)) {
    back(associationId, "error", "Pick a unit and enter the amount received.");
  }
  if (!["check", "cash", "other"].includes(method)) {
    back(
      associationId,
      "error",
      "Manual recording is for checks, cash, and other off-Stripe payments — bank and card payments must go through Stripe.",
    );
  }

  const supabase = await createClient();
  const { error } = await supabase.rpc("record_manual_payment", {
    p_association_id: associationId,
    p_unit_id: unitId,
    p_charge_id: chargeId,
    p_method: method,
    p_amount: amount,
    p_memo: memo,
    p_check_number: checkNumber,
  });
  if (error) back(associationId, "error", error.message);

  revalidatePath(`/a/${associationId}/payments`);
  revalidatePath(`/a/${associationId}`);
  back(associationId, "notice", "Payment recorded and posted to the ledger.");
}

// Reverse a recorded check/cash payment (entered twice, wrong amount,
// check came back). There is no edit and no delete for a payment: the
// state machine moves it to "returned", which posts the offsetting
// ledger entries and re-opens the charge — the same machinery a real
// bank return travels (migration 08), driven here by the treasurer
// instead of a webhook. Stripe payments are deliberately NOT offered
// this: their reversals arrive as webhook events, and a board button
// must never rewrite a bank's verdict.
export async function reverseManualPayment(
  associationId: string,
  formData: FormData,
) {
  await requireBoard(associationId);
  const paymentId = String(formData.get("payment_id") ?? "");
  const reason =
    String(formData.get("reason") ?? "").trim() ||
    "Reversed by the board — recorded in error.";
  if (!paymentId) back(associationId, "error", "Missing payment.");

  const service = createServiceClient();
  const { data: payment } = await service
    .from("payments")
    .select("id, association_id, method, status, stripe_payment_intent_id")
    .eq("id", paymentId)
    .maybeSingle();
  if (!payment || payment.association_id !== associationId) {
    back(associationId, "error", "Payment not found.");
  }
  if (
    payment.stripe_payment_intent_id ||
    !["check", "cash", "other"].includes(payment.method)
  ) {
    back(
      associationId,
      "error",
      "Only recorded check, cash, or other payments can be reversed here — online payments reverse through the bank.",
    );
  }
  if (payment.status !== "succeeded") {
    back(associationId, "error", "Only a payment that went through can be reversed.");
  }

  let result: Record<string, unknown>;
  try {
    result = await applyPaymentTransition(service, paymentId, "returned", {
      failureReason: reason,
    });
  } catch (e) {
    back(
      associationId,
      "error",
      e instanceof Error ? e.message : "The reversal did not go through.",
    );
  }
  if (!result!.applied) {
    back(associationId, "error", "That payment can no longer be reversed.");
  }

  revalidatePath(`/a/${associationId}/payments`);
  revalidatePath(`/a/${associationId}`);
  back(
    associationId,
    "notice",
    "Payment reversed — the charge is owed again.",
  );
}

export async function runAutopay(associationId: string) {
  await requireBoard(associationId);
  const association = await getAssociationPayments(associationId);
  if (!association) back(associationId, "error", "Association not found.");

  // The run itself lives in lib/autopay — the daily cron runs the
  // exact same code (restricted to charges whose due date arrived).
  // The board button charges everything currently owed.
  const service = createServiceClient();
  const { data: active } = await service
    .from("autopay_enrollments")
    .select("id")
    .eq("association_id", associationId)
    .eq("status", "active")
    .limit(1);
  if (!active || active.length === 0) {
    back(associationId, "notice", "No active autopay enrollments to run.");
  }

  const result = await runAutopayForAssociation(
    service,
    {
      id: associationId,
      stripe_connect_account_id: association.stripe_connect_account_id,
      cards_enabled: association.cards_enabled,
    },
    { onlyDue: false, today: new Date().toISOString().slice(0, 10) },
  );

  revalidatePath(`/a/${associationId}/payments`);
  revalidatePath(`/a/${associationId}`);
  back(
    associationId,
    result.problems.length ? "error" : "notice",
    `Autopay run: ${result.charged} charged, ${result.skipped} skipped (nothing owed, or already covered)` +
      (result.problems.length
        ? `. Problems: ${result.problems.join("; ")}`
        : "."),
  );
}
