// Plain-words explanations for payment failures, shown to boards and
// owners. Stripe's ACH return codes are bank-speak; nobody should have
// to guess what "R01" means. (Rule from the product: plain words,
// always — the person reading this is a volunteer treasurer.)

const ACH_RETURN_REASONS: Record<string, string> = {
  insufficient_funds:
    "The bank account did not have enough money when the payment was collected.",
  account_closed: "The bank account has been closed.",
  no_account: "The bank could not find that account.",
  account_frozen: "The bank account is frozen.",
  debit_not_authorized:
    "The account holder has not authorized this debit (or withdrew authorization).",
  customer_advise_not_authorized:
    "The account holder told their bank not to allow this debit.",
  invalid_account_number:
    "The account number was not valid — the bank could not use it.",
  invalid_currency: "The bank account cannot accept US dollar payments.",
  bank_account_restricted:
    "The bank account cannot accept ACH debits (some savings or money-market accounts restrict them).",
  generic_decline: "The bank declined the payment without giving a reason.",
  refer_to_customer:
    "The bank declined the payment and asked the account holder to contact them.",
  stop_payment: "The account holder stopped this payment at their bank.",
  payment_stopped: "The account holder stopped this payment at their bank.",
  authorization_revoked:
    "The account holder revoked authorization for these debits.",
};

const CARD_DECLINE_REASONS: Record<string, string> = {
  insufficient_funds: "The card did not have enough available funds.",
  card_declined: "The card was declined.",
  generic_decline: "The card was declined without a specific reason.",
  expired_card: "The card has expired.",
  incorrect_cvc: "The card's security code did not match.",
  processing_error:
    "The card network hit a temporary error — trying again usually works.",
  fraudulent: "The card issuer blocked the payment as suspected fraud.",
  do_not_honor: "The card issuer declined the payment (do not honor).",
  lost_card: "The card was reported lost.",
  stolen_card: "The card was reported stolen.",
};

/** Map a Stripe failure/decline code to a sentence a person understands. */
export function plainFailureReason(
  code: string | null | undefined,
  fallback?: string | null,
): string {
  if (code && ACH_RETURN_REASONS[code]) return ACH_RETURN_REASONS[code];
  if (code && CARD_DECLINE_REASONS[code]) return CARD_DECLINE_REASONS[code];
  if (fallback) return fallback;
  if (code) return `The payment failed (bank code: ${code}).`;
  return "The payment failed.";
}
