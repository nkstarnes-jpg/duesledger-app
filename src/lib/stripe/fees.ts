// Processing-fee quotes for owner payments.
//
// Bright line (product README): fees are passed through AT COST —
// DuesLedger never marks up a processing fee — and the exact fee is
// disclosed to the payer BEFORE they pay, and stored on the payment
// record (payments.fee_disclosed_at) as proof.
//
// Stripe's published US pricing (verify before go-live; these are the
// rates the quote math uses):
//   ACH Direct Debit: 0.8% of the transaction, capped at $5.00.
//   Card:             2.9% + $0.30.
//
// Because the fee itself is part of what the payer is charged, the
// quote grosses up: the total is chosen so that after Stripe takes its
// percentage of the TOTAL, the dues amount is fully covered.
//
// All math is integer cents. This file has no imports and uses only
// erasable TypeScript syntax so the fee math can be unit-tested
// directly (tests/fees/run.mjs) without a build step.

export type PayerMethod = "ach" | "card";

export interface PaymentQuote {
  method: PayerMethod;
  /** What the owner owes (dues portion), in cents. */
  duesCents: number;
  /** Stripe's fee, in cents — passed through at cost, never marked up. */
  feeCents: number;
  /** Total the payer is charged, in cents. */
  totalCents: number;
  /** Plain-words disclosure rendered on the pay screen before paying. */
  disclosure: string;
}

export const ACH_FEE_CAP_CENTS = 500; // Stripe's $5.00 ACH cap.

function dollars(cents: number): string {
  return `$${(cents / 100).toFixed(2)}`;
}

/**
 * ACH fee for a given total, in cents: 0.8% of the total, rounded,
 * capped at $5.00. This mirrors what Stripe actually deducts.
 */
export function achFeeForTotalCents(totalCents: number): number {
  return Math.min(Math.round(totalCents * 0.008), ACH_FEE_CAP_CENTS);
}

/**
 * Card fee for a given total, in cents: 2.9% of the total + $0.30.
 */
export function cardFeeForTotalCents(totalCents: number): number {
  return Math.round(totalCents * 0.029) + 30;
}

/**
 * Quote a payment: given the dues amount owed, compute the smallest
 * total such that (total − Stripe's fee on that total) >= dues.
 */
export function quotePayment(duesCents: number, method: PayerMethod): PaymentQuote {
  if (!Number.isInteger(duesCents) || duesCents <= 0) {
    throw new Error("dues amount must be a positive whole number of cents");
  }
  const feeFor =
    method === "ach" ? achFeeForTotalCents : cardFeeForTotalCents;

  let total = duesCents + feeFor(duesCents);
  // Gross-up can need one or two nudges because the fee is computed on
  // the total, not on the dues amount.
  while (total - feeFor(total) < duesCents) total += 1;

  const fee = feeFor(total);
  const disclosure =
    method === "ach"
      ? `Bank transfer (ACH): Stripe charges ${dollars(fee)} for this payment (0.8%, capped at $5.00). That exact amount is added to your dues — DuesLedger does not mark it up. Total charged: ${dollars(total)}.`
      : `Card: Stripe charges ${dollars(fee)} for this payment (2.9% + $0.30). That exact amount is added to your dues — DuesLedger does not mark it up. Total charged: ${dollars(total)}.`;

  return { method, duesCents, feeCents: fee, totalCents: total, disclosure };
}
