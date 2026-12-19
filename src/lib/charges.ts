import { createClient } from "@/lib/supabase/server";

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
