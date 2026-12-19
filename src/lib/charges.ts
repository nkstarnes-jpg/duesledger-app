import { createClient } from "@/lib/supabase/server";
import { toNumber } from "@/lib/format";

export interface AutoPostedCharges {
  period: string;
  created: number;
  totalAmount: number;
}

/** "2027-01" → "January 2027"; "2027-Q1" → "Q1 2027". */
export function periodLabel(period: string): string {
  const monthly = /^(\d{4})-(\d{2})$/.exec(period);
  if (monthly) {
    const d = new Date(Number(monthly[1]), Number(monthly[2]) - 1, 1);
    return d.toLocaleDateString("en-US", { month: "long", year: "numeric" });
  }
  const quarterly = /^(\d{4})-Q([1-4])$/.exec(period);
  if (quarterly) return `Q${quarterly[2]} ${quarterly[1]}`;
  return period;
}

/**
 * Post the current period's dues charges if they are not posted yet.
 *
 * This is the "charges post themselves" path: when a board member opens
 * Home or the Dues page and the active schedule's current period has no
 * charges, we run the exact same generate_charges RPC the manual button
 * used. The RPC is idempotent (a period can never be generated twice —
 * the unique constraint is the backstop), so calling this on every page
 * load is safe: at most one load per period actually creates charges.
 *
 * Returns what was posted when this call created charges, and null in
 * every other case (already posted, no schedule covers this period, no
 * units yet, RPC refused). It never throws — auto-posting must never
 * break the page that triggered it.
 */
export async function ensureCurrentPeriodCharges(
  associationId: string,
): Promise<AutoPostedCharges | null> {
  try {
    const supabase = await createClient();
    const { data, error } = await supabase.rpc("generate_charges", {
      p_association_id: associationId,
      p_period: null,
    });
    if (error || !data) return null;
    const result = data as {
      period: string;
      created: number;
      skipped: number;
      total_amount: number | string;
    };
    if (!result.created || result.created <= 0) return null;
    return {
      period: result.period,
      created: result.created,
      totalAmount: Number(result.total_amount),
    };
  } catch {
    return null;
  }
}

export interface ChargeBalance {
  /** Late fees posted against this charge (ledger late_fee entries). */
  fees: number;
  /** Money applied to this charge by payments that went through. */
  applied: number;
  /** amount + fees − applied, floored at zero. */
  balance: number;
}

type SupabaseLike = Awaited<ReturnType<typeof createClient>>;

/**
 * The per-charge balance every screen must agree on — the same
 * arithmetic Who&rsquo;s behind and the unit balances use:
 *
 *   balance = charge amount + its late fees − payments applied
 *
 * "Payments applied" is the charge's allocations from succeeded
 * payments, PLUS the unapplied remainder of any payment that was
 * aimed at this charge (a per-charge payment of dues + late fee
 * allocates only up to the dues in the posting RPC; the rest lands in
 * the operating fund as the unit's credit, but it was paid against
 * THIS charge, so this charge's balance is where it counts).
 */
export async function getChargeBalances(
  supabase: SupabaseLike,
  charges: { id: string; amount: number | string }[],
): Promise<Map<string, ChargeBalance>> {
  const result = new Map<string, ChargeBalance>();
  for (const c of charges) {
    result.set(c.id, { fees: 0, applied: 0, balance: toNumber(c.amount) });
  }
  if (charges.length === 0) return result;
  const ids = charges.map((c) => c.id);

  const { data: feeData } = await supabase
    .from("ledger_entries")
    .select("source_id, amount")
    .eq("source_type", "charge")
    .eq("entry_type", "late_fee")
    .in("source_id", ids);
  for (const row of (feeData ?? []) as {
    source_id: string;
    amount: number | string;
  }[]) {
    const entry = result.get(row.source_id);
    if (entry) entry.fees += toNumber(row.amount);
  }

  const { data: allocData } = await supabase
    .from("payment_allocations")
    .select("charge_id, amount, payments!inner(status)")
    .in("charge_id", ids);
  const allocRows = (allocData ?? []) as unknown as {
    charge_id: string;
    amount: number | string;
    payments: { status: string };
  }[];
  for (const a of allocRows) {
    if (a.payments.status !== "succeeded") continue;
    const entry = result.get(a.charge_id);
    if (entry) entry.applied += toNumber(a.amount);
  }

  // Remainders of payments aimed at one of these charges: what the
  // payer sent (net of the processing fee) beyond what the posting
  // allocated anywhere.
  const { data: targetedData } = await supabase
    .from("payments")
    .select("id, charge_id, amount, processing_fee")
    .eq("status", "succeeded")
    .in("charge_id", ids);
  const targeted = (targetedData ?? []) as unknown as {
    id: string;
    charge_id: string;
    amount: number | string;
    processing_fee: number | string;
  }[];
  if (targeted.length > 0) {
    const { data: theirAllocs } = await supabase
      .from("payment_allocations")
      .select("payment_id, amount")
      .in(
        "payment_id",
        targeted.map((p) => p.id),
      );
    const allocatedByPayment = new Map<string, number>();
    for (const a of (theirAllocs ?? []) as {
      payment_id: string;
      amount: number | string;
    }[]) {
      allocatedByPayment.set(
        a.payment_id,
        (allocatedByPayment.get(a.payment_id) ?? 0) + toNumber(a.amount),
      );
    }
    for (const p of targeted) {
      const net = toNumber(p.amount) - toNumber(p.processing_fee);
      const remainder = net - (allocatedByPayment.get(p.id) ?? 0);
      if (remainder <= 0) continue;
      const entry = result.get(p.charge_id);
      if (entry) entry.applied += remainder;
    }
  }

  for (const c of charges) {
    const entry = result.get(c.id)!;
    entry.balance = Math.max(
      0,
      Math.round((toNumber(c.amount) + entry.fees - entry.applied) * 100) /
        100,
    );
  }
  return result;
}
