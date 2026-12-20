"use server";

import { headers } from "next/headers";
import { revalidatePath } from "next/cache";
import { redirect } from "next/navigation";
import { createClient } from "@/lib/supabase/server";
import { createServiceClient } from "@/lib/supabase/service";
import { getChargeBalances } from "@/lib/charges";
import { getMembership } from "@/lib/associations";
import { fixtureMode } from "@/lib/stripe/server";
import {
  applyPaymentTransition,
  createAutopaySetupSession,
  createCheckoutSessionForPayment,
  ensureStripeCustomer,
} from "@/lib/stripe/connect";
import { quotePayment, type PayerMethod } from "@/lib/stripe/fees";
import { toNumber } from "@/lib/format";

function back(
  associationId: string,
  key: "error" | "notice",
  message: string,
  extra = "",
): never {
  redirect(
    `/a/${associationId}/pay?${key}=` + encodeURIComponent(message) + extra,
  );
}

async function baseUrl(): Promise<string> {
  if (process.env.NEXT_PUBLIC_APP_URL) return process.env.NEXT_PUBLIC_APP_URL;
  const h = await headers();
  const host = h.get("host") ?? "localhost:3000";
  const proto = host.startsWith("localhost") ? "http" : "https";
  return `${proto}://${host}`;
}

/**
 * How much of one charge is still owed — the shared balance from
 * lib/charges: dues remainder PLUS any late fee on the charge, so a
 * per-charge payment settles the whole charge, never just the dues.
 */
async function chargeOutstanding(
  supabase: Awaited<ReturnType<typeof createClient>>,
  chargeId: string,
): Promise<number> {
  const { data: charge } = await supabase
    .from("charges")
    .select("id, amount")
    .eq("id", chargeId)
    .maybeSingle();
  if (!charge) return 0;
  const balances = await getChargeBalances(supabase, [
    charge as { id: string; amount: number | string },
  ]);
  return balances.get(chargeId)?.balance ?? 0;
}

/**
 * The one-tap claim on the Pay dues page: the signed-in owner's email
 * matches an owner record the board entered, they tap "Yes, link it",
 * and claim_owner_portal does the linking (it only ever links rows
 * whose email matches the login — the RPC is the guard, this action
 * is just the door). The pay screen then renders in place.
 */
export async function claimMyUnit(associationId: string) {
  const membership = await getMembership(associationId);
  if (!membership) {
    back(associationId, "error", "You are not a member of this association.");
  }
  const supabase = await createClient();
  const { error } = await supabase.rpc("claim_owner_portal");
  if (error) back(associationId, "error", error.message);
  revalidatePath(`/a/${associationId}/pay`);
  back(
    associationId,
    "notice",
    "Your unit is linked to your login — your balance is below.",
  );
}

export async function startPayment(associationId: string, formData: FormData) {
  const membership = await getMembership(associationId);
  if (!membership) {
    back(associationId, "error", "You are not a member of this association.");
  }
  const unitId = String(formData.get("unit_id") ?? "");
  const chargeId = String(formData.get("charge_id") ?? "") || null;
  const method = (String(formData.get("method") ?? "ach") === "card"
    ? "card"
    : "ach") as PayerMethod;
  if (!unitId) back(associationId, "error", "Missing unit.");

  const supabase = await createClient();

  // The amount owed is computed here, server-side, from the charges —
  // never taken from the form. The fee quote is computed from that
  // amount, shown on this page before the click, and the RPC stamps
  // fee_disclosed_at on the payment row as the disclosure record.
  let owed: number;
  if (chargeId) {
    owed = await chargeOutstanding(supabase, chargeId);
  } else {
    const { data: balance } = await supabase
      .from("unit_balances")
      .select("balance")
      .eq("unit_id", unitId)
      .maybeSingle();
    owed = Math.max(0, toNumber(balance?.balance));
  }
  if (!(owed > 0)) {
    back(associationId, "notice", "Nothing is owed right now — thank you.");
  }
  const quote = quotePayment(Math.round(owed * 100), method);

  const { data: paymentId, error } = await supabase.rpc("create_owner_payment", {
    p_association_id: associationId,
    p_unit_id: unitId,
    p_charge_id: chargeId,
    p_method: method,
    p_amount: quote.totalCents / 100,
    p_processing_fee: quote.feeCents / 100,
  });
  if (error) back(associationId, "error", error.message);

  revalidatePath(`/a/${associationId}/pay`);

  if (fixtureMode()) {
    // No Stripe to redirect to — land back on the pay page, where the
    // clearly-labeled test panel drives this payment through the same
    // state machine the webhook would.
    back(
      associationId,
      "notice",
      `Fixture mode: payment of $${(quote.totalCents / 100).toFixed(2)} created (dues $${(quote.duesCents / 100).toFixed(2)} + Stripe fee $${(quote.feeCents / 100).toFixed(2)}, disclosed above). Use the test panel to complete it.`,
      `&fixture_payment=${paymentId}`,
    );
  }

  const { data: association } = await supabase
    .from("associations")
    .select("stripe_connect_account_id, stripe_onboarding_status")
    .eq("id", associationId)
    .maybeSingle();
  if (
    !association?.stripe_connect_account_id ||
    association.stripe_onboarding_status !== "active"
  ) {
    back(
      associationId,
      "error",
      "Online payment is not fully set up for this association yet — the board needs to finish connecting Stripe. You can still pay by check.",
    );
  }
  const { data: unit } = await supabase
    .from("units")
    .select("unit_label")
    .eq("id", unitId)
    .maybeSingle();

  const service = createServiceClient();
  const session = await createCheckoutSessionForPayment(
    { id: paymentId as string, association_id: associationId, unit_id: unitId, method },
    { duesCents: quote.duesCents, feeCents: quote.feeCents },
    association.stripe_connect_account_id,
    await baseUrl(),
    unit?.unit_label ?? "",
  );
  await service
    .from("payments")
    .update({ stripe_checkout_session_id: session.id })
    .eq("id", paymentId as string);
  if (!session.url) {
    back(associationId, "error", "Stripe did not return a payment page.");
  }
  redirect(session.url);
}

/**
 * FIXTURE MODE ONLY: drive a payment through the state machine the
 * way a webhook would, so the full money path (posting, returns,
 * reversals) is exercisable without a Stripe account. Disabled the
 * moment real keys are configured.
 */
export async function simulatePayment(
  associationId: string,
  formData: FormData,
) {
  if (!fixtureMode()) {
    back(
      associationId,
      "error",
      "Test simulation is off — Stripe is configured, so payments move only through Stripe.",
    );
  }
  const membership = await getMembership(associationId);
  if (!membership) back(associationId, "error", "Not a member.");

  const paymentId = String(formData.get("payment_id") ?? "");
  const outcome = String(formData.get("outcome") ?? "");
  if (!paymentId || !["succeeded", "failed", "returned"].includes(outcome)) {
    back(associationId, "error", "Missing payment or outcome.");
  }

  const service = createServiceClient();
  const { data: payment } = await service
    .from("payments")
    .select("id, unit_id, status")
    .eq("id", paymentId)
    .eq("association_id", associationId)
    .maybeSingle();
  if (!payment) back(associationId, "error", "Payment not found.");

  // The simulator may only touch payments for units the signed-in user
  // owns (or any unit, if they are on the board).
  const supabase = await createClient();
  const {
    data: { user },
  } = await supabase.auth.getUser();
  const { data: ownerRow } = await supabase
    .from("owners")
    .select("id")
    .eq("unit_id", payment.unit_id)
    .eq("portal_user_id", user?.id ?? "")
    .is("ownership_end", null)
    .maybeSingle();
  const isBoard = ["president", "treasurer", "secretary", "board_member"].includes(
    membership.role,
  );
  if (!ownerRow && !isBoard) {
    back(associationId, "error", "That payment is not for one of your units.");
  }

  if (outcome === "succeeded") {
    if (payment.status === "pending") {
      await applyPaymentTransition(service, paymentId, "processing");
    }
    await applyPaymentTransition(service, paymentId, "succeeded");
  } else if (outcome === "failed") {
    if (payment.status === "pending") {
      await applyPaymentTransition(service, paymentId, "processing");
    }
    await applyPaymentTransition(service, paymentId, "failed", {
      failureCode: "insufficient_funds",
      failureReason:
        "The bank account did not have enough money. (Fixture simulation.)",
    });
  } else {
    await applyPaymentTransition(service, paymentId, "returned", {
      failureCode: "insufficient_funds",
      failureReason:
        "The bank returned this payment: the account did not have enough money. (Fixture simulation.)",
    });
  }

  revalidatePath(`/a/${associationId}/pay`);
  revalidatePath(`/a/${associationId}`);
  back(
    associationId,
    "notice",
    outcome === "succeeded"
      ? "Fixture: payment succeeded and posted to the ledger."
      : outcome === "failed"
        ? "Fixture: payment failed — nothing posted, the charge is still open."
        : "Fixture: the bank returned the payment — its ledger entries were reversed and the charge re-opened.",
  );
}

export async function setAutopay(associationId: string, formData: FormData) {
  const membership = await getMembership(associationId);
  if (!membership) back(associationId, "error", "Not a member.");

  const unitId = String(formData.get("unit_id") ?? "");
  const action = String(formData.get("action") ?? "");
  const method = String(formData.get("method") ?? "ach") === "card" ? "card" : "ach";
  if (!unitId) back(associationId, "error", "Missing unit.");

  const supabase = await createClient();
  const {
    data: { user },
  } = await supabase.auth.getUser();
  if (!user) back(associationId, "error", "Not signed in.");

  const { data: ownerRow } = await supabase
    .from("owners")
    .select("id, display_name, email")
    .eq("unit_id", unitId)
    .eq("portal_user_id", user.id)
    .is("ownership_end", null)
    .maybeSingle();
  const isBoard = ["president", "treasurer", "secretary", "board_member"].includes(
    membership.role,
  );
  if (!ownerRow && !isBoard) {
    back(associationId, "error", "You can only manage autopay for your own unit.");
  }

  if (action === "enroll") {
    if (!ownerRow) {
      back(associationId, "error", "Only the unit's owner can enroll in autopay.");
    }
    if (!fixtureMode()) {
      // Live enrollment: the owner enters bank details on Stripe's
      // own hosted page (a Checkout session in setup mode, on the
      // association's connected account). We never see the numbers.
      // The checkout.session.completed webhook writes the enrollment
      // row when Stripe confirms the setup — consent_at is stamped
      // there, at the moment the setup actually completes.
      const { data: association } = await supabase
        .from("associations")
        .select("stripe_connect_account_id, stripe_onboarding_status, cards_enabled")
        .eq("id", associationId)
        .maybeSingle();
      if (
        !association?.stripe_connect_account_id ||
        association.stripe_onboarding_status !== "active"
      ) {
        back(
          associationId,
          "error",
          "Online payment is not fully set up for this association yet — the board needs to finish connecting Stripe before autopay can start.",
        );
      }
      const customerId = await ensureStripeCustomer(
        association.stripe_connect_account_id,
        {
          display_name: ownerRow.display_name as string,
          email: (ownerRow.email as string | null) ?? null,
        },
        unitId,
      );
      const session = await createAutopaySetupSession(
        association.stripe_connect_account_id,
        customerId,
        {
          associationId,
          unitId,
          ownerId: ownerRow.id as string,
          method,
          cardsEnabled: association.cards_enabled === true,
        },
        await baseUrl(),
      );
      if (!session.url) {
        back(associationId, "error", "Stripe did not return a setup page.");
      }
      redirect(session.url);
    }
    const { error } = await supabase.from("autopay_enrollments").insert({
      association_id: associationId,
      unit_id: unitId,
      owner_id: ownerRow.id,
      method,
      status: "active",
      stripe_customer_id: `cus_fixture_${unitId.slice(0, 8)}`,
      stripe_payment_method_id: `pm_fixture_${unitId.slice(0, 8)}`,
    });
    if (error) back(associationId, "error", error.message);
    revalidatePath(`/a/${associationId}/pay`);
    back(
      associationId,
      "notice",
      "Autopay is ON (fixture enrollment). Each run charges what the unit owes plus Stripe's at-cost fee, disclosed here and on every payment record.",
    );
  }

  const statusByAction: Record<string, string> = {
    pause: "paused",
    resume: "active",
    cancel: "cancelled",
  };
  const newStatus = statusByAction[action];
  if (!newStatus) back(associationId, "error", "Unknown autopay action.");

  let query = supabase
    .from("autopay_enrollments")
    .update({ status: newStatus })
    .eq("association_id", associationId)
    .eq("unit_id", unitId);
  query =
    action === "resume"
      ? query.eq("status", "paused")
      : query.in("status", ["active", "paused"]);
  const { error } = await query;
  if (error) back(associationId, "error", error.message);

  revalidatePath(`/a/${associationId}/pay`);
  back(
    associationId,
    "notice",
    action === "pause"
      ? "Autopay paused — you can pay manually any time."
      : action === "resume"
        ? "Autopay is ON again."
        : "Autopay canceled.",
  );
}

/**
 * Questions, direction 1 — the owner asks the board. The RPC
 * (ask_board_question) resolves the caller's current owner row for
 * the unit, enforces the board's on/off switch and the two-open
 * cap, and queues the board's email notification; this action is
 * just the door. Refusals come back in plain words.
 */
export async function askBoardQuestion(
  associationId: string,
  formData: FormData,
) {
  const membership = await getMembership(associationId);
  if (!membership) {
    back(associationId, "error", "You are not a member of this association.");
  }
  const unitId = String(formData.get("unit_id") ?? "");
  const question = String(formData.get("question") ?? "").trim();
  if (!unitId) back(associationId, "error", "Missing unit.");
  if (!question) back(associationId, "error", "Write your question first.");

  const supabase = await createClient();
  const { error } = await supabase.rpc("ask_board_question", {
    p_association_id: associationId,
    p_unit_id: unitId,
    p_question: question,
  });
  if (error) back(associationId, "error", error.message);

  revalidatePath(`/a/${associationId}/pay`);
  revalidatePath(`/a/${associationId}/questions`);
  back(
    associationId,
    "notice",
    "Question sent to the board. Their answer will arrive by email and appear on this page.",
  );
}

/**
 * Questions, direction 2 — the owner answers a board question for
 * their unit. The RPC (answer_board_question) checks the question
 * is open, resolves the caller's owner row, and refuses a second
 * answer from the same unit in plain words. The answer is visible
 * to the board only — never to other owners.
 */
export async function answerBoardQuestion(
  associationId: string,
  formData: FormData,
) {
  const membership = await getMembership(associationId);
  if (!membership) {
    back(associationId, "error", "You are not a member of this association.");
  }
  const unitId = String(formData.get("unit_id") ?? "");
  const boardQuestionId = String(formData.get("board_question_id") ?? "");
  const answer = String(formData.get("answer") ?? "").trim();
  if (!unitId || !boardQuestionId) {
    back(associationId, "error", "Missing question.");
  }
  if (!answer) back(associationId, "error", "Write your answer first.");

  const supabase = await createClient();
  const { error } = await supabase.rpc("answer_board_question", {
    p_board_question_id: boardQuestionId,
    p_unit_id: unitId,
    p_answer: answer,
  });
  if (error) back(associationId, "error", error.message);

  revalidatePath(`/a/${associationId}/pay`);
  revalidatePath(`/a/${associationId}/questions`);
  back(
    associationId,
    "notice",
    "Answer sent. Only the board can see it — no other owner ever does.",
  );
}
