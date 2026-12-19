"use server";

import { headers } from "next/headers";
import { revalidatePath } from "next/cache";
import { redirect } from "next/navigation";
import { createClient } from "@/lib/supabase/server";
import { createServiceClient } from "@/lib/supabase/service";
import { getBoardMembership } from "@/lib/associations";
import { fixtureMode } from "@/lib/stripe/server";
import {
  applyPaymentTransition,
  chargeAutopayEnrollment,
  createConnectAccount,
  createDashboardLink,
  createOnboardingLink,
  syncConnectStatus,
} from "@/lib/stripe/connect";
import { quotePayment } from "@/lib/stripe/fees";
import { toNumber } from "@/lib/format";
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

  const service = createServiceClient();
  const { data: enrollments } = await service
    .from("autopay_enrollments")
    .select(
      "id, unit_id, owner_id, method, stripe_customer_id, stripe_payment_method_id",
    )
    .eq("association_id", associationId)
    .eq("status", "active");

  const rows = enrollments ?? [];
  if (rows.length === 0) {
    back(associationId, "notice", "No active autopay enrollments to run.");
  }

  let charged = 0;
  let skipped = 0;
  const problems: string[] = [];

  for (const enrollment of rows) {
    const { data: openCharges } = await service
      .from("charges")
      .select("id, amount, operating_portion, reserve_portion, status")
      .eq("unit_id", enrollment.unit_id)
      .in("status", ["open", "partially_paid"])
      .order("due_date", { ascending: true });
    const { data: allocations } = await service
      .from("payment_allocations")
      .select("charge_id, amount, payments!inner(status)")
      .eq("unit_id", enrollment.unit_id);
    const paidByCharge = new Map<string, number>();
    for (const a of (allocations ?? []) as unknown as {
      charge_id: string;
      amount: number | string;
      payments: { status: string };
    }[]) {
      if (a.payments.status === "succeeded") {
        paidByCharge.set(
          a.charge_id,
          (paidByCharge.get(a.charge_id) ?? 0) + toNumber(a.amount),
        );
      }
    }
    const owed = (openCharges ?? []).reduce(
      (sum, c) =>
        sum +
        Math.max(
          0,
          toNumber((c as { amount: number | string }).amount) -
            (paidByCharge.get((c as { id: string }).id) ?? 0),
        ),
      0,
    );
    if (owed <= 0) {
      skipped += 1;
      continue;
    }

    const method = enrollment.method === "card" ? "card" : "ach";
    if (method === "card" && !association.cards_enabled) {
      problems.push("a card autopay enrollment exists but cards are off");
      continue;
    }
    const quote = quotePayment(Math.round(owed * 100), method);

    // The enrollment itself is the standing fee disclosure: the owner
    // agreed at enrollment that Stripe's at-cost fee is added to each
    // autopay charge. fee_disclosed_at is stamped for that reason.
    const { data: payment, error: insertError } = await service
      .from("payments")
      .insert({
        association_id: associationId,
        unit_id: enrollment.unit_id,
        owner_id: enrollment.owner_id,
        charge_id: null,
        method,
        status: "pending",
        amount: quote.totalCents / 100,
        processing_fee: quote.feeCents / 100,
        fee_disclosed_at: new Date().toISOString(),
        stripe_connect_account_id: association.stripe_connect_account_id,
      })
      .select("id")
      .single();
    if (insertError || !payment) {
      problems.push(`creating an autopay payment failed: ${insertError?.message}`);
      continue;
    }

    try {
      if (fixtureMode()) {
        // Fixture mode: no Stripe to collect from — drive the state
        // machine straight through so the flow is provable offline.
        await applyPaymentTransition(service, payment.id, "processing");
        await applyPaymentTransition(service, payment.id, "succeeded");
      } else {
        if (!association.stripe_connect_account_id) {
          throw new Error("the association has no Stripe account yet");
        }
        const intent = await chargeAutopayEnrollment(
          enrollment as {
            id: string;
            stripe_customer_id: string;
            stripe_payment_method_id: string;
            method: string;
          },
          payment as { id: string },
          quote.totalCents,
          association.stripe_connect_account_id,
          "DuesLedger autopay — association dues",
        );
        await service
          .from("payments")
          .update({ stripe_payment_intent_id: intent.id })
          .eq("id", payment.id);
        if (intent.status === "succeeded") {
          await applyPaymentTransition(service, payment.id, "succeeded");
        } else if (intent.status === "processing") {
          await applyPaymentTransition(service, payment.id, "processing");
        } else if (intent.status === "requires_action") {
          problems.push(
            "one autopay charge needs the owner to re-confirm their bank — left pending",
          );
        } else {
          await applyPaymentTransition(service, payment.id, "failed", {
            failureReason: "The autopay charge did not go through.",
          });
        }
      }
      charged += 1;
    } catch (e) {
      problems.push(e instanceof Error ? e.message : String(e));
    }
  }

  revalidatePath(`/a/${associationId}/payments`);
  revalidatePath(`/a/${associationId}`);
  back(
    associationId,
    problems.length ? "error" : "notice",
    `Autopay run: ${charged} charged, ${skipped} skipped (nothing owed)` +
      (problems.length ? `. Problems: ${problems.join("; ")}` : "."),
  );
}
