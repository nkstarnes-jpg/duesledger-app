import type { SupabaseClient } from "@supabase/supabase-js";
import { getChargeBalances } from "@/lib/charges";
import {
  applyPaymentTransition,
  chargeAutopayEnrollment,
} from "@/lib/stripe/connect";
import { fixtureMode } from "@/lib/stripe/server";
import { quotePayment } from "@/lib/stripe/fees";

// The autopay runner — one implementation, two callers:
//
//   * The board's "Run autopay now" button (Payments page): charges
//     every open charge an enrolled unit owes, right now.
//   * The daily cron (/api/cron/autopay): charges only charges whose
//     due date has arrived (due_date <= today).
//
// Charges are created ONE PER CHARGE (payments.charge_id set,
// is_autopay true), never as one lump per unit — that is what makes
// the double-charge guard exact:
//
//   * Before creating a payment, the runner checks for a live
//     autopay payment already attached to the charge (pending,
//     processing, or succeeded) and skips the charge if one exists.
//   * The database backstops the check with the partial unique index
//     payments_one_live_autopay_per_charge (migration 26): even if
//     the cron, the board button, and a retry race, the second insert
//     is refused. A unit can never be charged twice for the same
//     charge. Failed / returned / canceled attempts do not block a
//     later retry — the index only covers live states.
//
// Amounts come from getChargeBalances — the same per-charge balance
// (dues + late fees − payments applied) every screen shows — so an
// autopay charge can never disagree with the pay page by a cent.
// The fee quote is the standing enrollment disclosure: the owner
// agreed at enrollment that Stripe's at-cost fee is added to each
// charge, so fee_disclosed_at is stamped with the enrollment's
// consent time.
//
// Every payment lands as an ordinary payment row and moves through
// apply_payment_transition, so ledger posting, allocations, balances,
// and receipts are identical to a manual payment — because it IS the
// manual path, driven by the enrollment instead of a click.

type Db = SupabaseClient;

export interface AutopayRunSummary {
  /** Payments created and charged (or fixture-completed). */
  charged: number;
  /** Charges skipped: nothing owed, not due yet, or already covered. */
  skipped: number;
  problems: string[];
}

interface EnrollmentRow {
  id: string;
  unit_id: string;
  owner_id: string;
  method: string;
  stripe_customer_id: string;
  stripe_payment_method_id: string;
  consent_at: string;
}

const LIVE_AUTOPAY_STATES = ["pending", "processing", "succeeded"];

export async function runAutopayForAssociation(
  db: Db,
  association: {
    id: string;
    stripe_connect_account_id: string | null;
    cards_enabled: boolean;
  },
  opts: { onlyDue: boolean; today: string },
): Promise<AutopayRunSummary> {
  const summary: AutopayRunSummary = { charged: 0, skipped: 0, problems: [] };

  const { data: enrollments } = await db
    .from("autopay_enrollments")
    .select(
      "id, unit_id, owner_id, method, stripe_customer_id, stripe_payment_method_id, consent_at",
    )
    .eq("association_id", association.id)
    .eq("status", "active");
  const rows = (enrollments ?? []) as unknown as EnrollmentRow[];

  for (const enrollment of rows) {
    const method = enrollment.method === "card" ? "card" : "ach";
    if (method === "card" && !association.cards_enabled) {
      summary.problems.push(
        "a card autopay enrollment exists but cards are off",
      );
      continue;
    }

    let chargesQuery = db
      .from("charges")
      .select("id, amount, due_date, status")
      .eq("unit_id", enrollment.unit_id)
      .in("status", ["open", "partially_paid"])
      .order("due_date", { ascending: true });
    if (opts.onlyDue) chargesQuery = chargesQuery.lte("due_date", opts.today);
    const { data: chargesData } = await chargesQuery;
    const charges = (chargesData ?? []) as unknown as {
      id: string;
      amount: number | string;
      due_date: string;
    }[];
    if (charges.length === 0) {
      summary.skipped += 1;
      continue;
    }

    const balances = await getChargeBalances(
      db as unknown as Parameters<typeof getChargeBalances>[0],
      charges,
    );

    for (const charge of charges) {
      const balance = balances.get(charge.id)?.balance ?? 0;
      if (balance <= 0) {
        summary.skipped += 1;
        continue;
      }

      // The guard, checked before creating anything: a live autopay
      // payment already attached to this charge means this charge is
      // being (or has been) collected — never create a second one.
      const { data: existing } = await db
        .from("payments")
        .select("id")
        .eq("charge_id", charge.id)
        .eq("is_autopay", true)
        .in("status", LIVE_AUTOPAY_STATES)
        .limit(1);
      if (existing && existing.length > 0) {
        summary.skipped += 1;
        continue;
      }

      const quote = quotePayment(Math.round(balance * 100), method);
      const { data: payment, error: insertError } = await db
        .from("payments")
        .insert({
          association_id: association.id,
          unit_id: enrollment.unit_id,
          owner_id: enrollment.owner_id,
          charge_id: charge.id,
          method,
          status: "pending",
          amount: quote.totalCents / 100,
          processing_fee: quote.feeCents / 100,
          fee_disclosed_at: enrollment.consent_at,
          is_autopay: true,
          stripe_connect_account_id: association.stripe_connect_account_id,
        })
        .select("id")
        .single();
      if (insertError || !payment) {
        // 23505 = the unique guard fired (a racing run won). That is
        // a skip, not a problem: the charge is covered exactly once.
        if (insertError?.code === "23505") {
          summary.skipped += 1;
          continue;
        }
        summary.problems.push(
          `creating an autopay payment failed: ${insertError?.message}`,
        );
        continue;
      }

      try {
        if (fixtureMode()) {
          await applyPaymentTransition(db, payment.id, "processing");
          await applyPaymentTransition(db, payment.id, "succeeded");
        } else {
          if (!association.stripe_connect_account_id) {
            throw new Error("the association has no Stripe account yet");
          }
          const intent = await chargeAutopayEnrollment(
            enrollment,
            payment as { id: string },
            quote.totalCents,
            association.stripe_connect_account_id,
            "DuesLedger autopay — association dues",
          );
          await db
            .from("payments")
            .update({ stripe_payment_intent_id: intent.id })
            .eq("id", payment.id);
          if (intent.status === "succeeded") {
            await applyPaymentTransition(db, payment.id, "succeeded");
          } else if (intent.status === "processing") {
            await applyPaymentTransition(db, payment.id, "processing");
          } else if (intent.status === "requires_action") {
            summary.problems.push(
              "one autopay charge needs the owner to re-confirm their bank — left pending",
            );
          } else {
            await applyPaymentTransition(db, payment.id, "failed", {
              failureReason: "The autopay charge did not go through.",
            });
          }
        }
        summary.charged += 1;
      } catch (e) {
        const message = e instanceof Error ? e.message : String(e);
        summary.problems.push(message);
        // A charge attempt that threw (e.g. the bank refused the
        // debit at confirm time) must not sit in "pending" forever —
        // mark it failed so the owner sees the plain failure notice
        // and the normal reminder / late-fee rules apply. The guard
        // ignores failed rows, so the next run may retry.
        try {
          await applyPaymentTransition(db, payment.id, "failed", {
            failureReason:
              "The autopay charge did not go through. Your dues are still owed — you can pay on the Pay dues page.",
          });
        } catch {
          // Already moved by the webhook — nothing more to do.
        }
      }
    }
  }

  return summary;
}

/**
 * The daily cron run: every association with at least one active
 * enrollment, charging only charges whose due date has arrived.
 */
export async function runAutopayCron(
  db: Db,
  today: string,
): Promise<{
  associations: number;
  charged: number;
  skipped: number;
  problems: string[];
}> {
  const { data: active } = await db
    .from("autopay_enrollments")
    .select("association_id")
    .eq("status", "active");
  const associationIds = [
    ...new Set(
      ((active ?? []) as { association_id: string }[]).map(
        (r) => r.association_id,
      ),
    ),
  ];

  const totals = { associations: 0, charged: 0, skipped: 0, problems: [] as string[] };
  for (const associationId of associationIds) {
    const { data: association } = await db
      .from("associations")
      .select("id, stripe_connect_account_id, cards_enabled")
      .eq("id", associationId)
      .maybeSingle();
    if (!association) continue;
    totals.associations += 1;
    const result = await runAutopayForAssociation(
      db,
      association as {
        id: string;
        stripe_connect_account_id: string | null;
        cards_enabled: boolean;
      },
      { onlyDue: true, today },
    );
    totals.charged += result.charged;
    totals.skipped += result.skipped;
    totals.problems.push(...result.problems);
  }
  return totals;
}
