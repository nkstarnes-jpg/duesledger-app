import { createClient } from "@/lib/supabase/server";
import { getChargeBalances } from "@/lib/charges";
import { toNumber } from "@/lib/format";

// The year-end packet computation — one place, used by the year-end
// page (the formatted summary a board reads at the annual meeting)
// and by its ZIP download (the same numbers as CSVs for the CPA).
//
// Everything ties to the ledger by construction:
//   opening balance (per fund) = opening_balance entries (whenever
//     they were posted — a board that sets up mid-year posts them
//     mid-year) + every other entry posted before Jan 1
//   closing balance (per fund) = opening + the year's charges and
//     late fees − the year's expenses ± transfers, adjustments, and
//     reversals of non-payment entries
// so the packet can never disagree with the books — it IS the books,
// grouped. Entry signs follow the ledger convention (charges and
// late fees positive, payments and expenses negative); the packet
// presents them as positive amounts in plain columns.
//
// Payments are NOT subtracted in the closing formula: a payment
// settles a charge that is already counted in dues billed, so
// subtracting it would count the collection twice and understate
// the fund. Collected money is reported as its own memo column
// (paymentsCollected), and a reversal of a payment nets against
// that memo only. The closing balance is the fund's book position —
// the cash in the bank plus what owners still owe the fund.
//
// Expenses by vendor/category come from the expenses table (the
// who/what/why around the money), excluding reversed expenses.
// "Still owed" is the balance TODAY on the year's charges, computed
// by getChargeBalances — the same number every other screen shows.

type SupabaseLike = Awaited<ReturnType<typeof createClient>>;

export interface FundYearRow {
  fundId: string;
  name: string;
  fundType: string;
  opening: number;
  duesBilled: number;
  lateFees: number;
  paymentsCollected: number;
  expenses: number;
  other: number;
  closing: number;
}

export interface YearEndData {
  year: number;
  associationName: string;
  funds: FundYearRow[];
  totals: Omit<FundYearRow, "fundId" | "name" | "fundType">;
  expensesByVendor: { vendor: string; count: number; total: number }[];
  expensesByCategory: { category: string; count: number; total: number }[];
  reserve: {
    requiredTotal: number | null;
    percentFunded: number | null;
    balance: number | null;
  };
  unpaidOnYearCharges: number;
  unpaidChargeCount: number;
}

interface LedgerRow {
  id: string;
  fund_id: string;
  entry_type: string;
  amount: number | string;
  created_at: string;
  reverses_entry_id: string | null;
}

const round2 = (n: number) => Math.round(n * 100) / 100;

export async function getYearEndData(
  supabase: SupabaseLike,
  associationId: string,
  year: number,
): Promise<YearEndData> {
  const start = `${year}-01-01T00:00:00.000Z`;
  const end = `${year + 1}-01-01T00:00:00.000Z`;

  const { data: assocData } = await supabase
    .from("associations")
    .select("display_name, legal_name")
    .eq("id", associationId)
    .maybeSingle();
  const assoc = assocData as {
    display_name: string;
    legal_name: string;
  } | null;

  const { data: fundsData } = await supabase
    .from("funds")
    .select("id, name, fund_type")
    .eq("association_id", associationId)
    .order("fund_type", { ascending: true })
    .order("name", { ascending: true });
  const funds = (fundsData ?? []) as unknown as {
    id: string;
    name: string;
    fund_type: string;
  }[];

  const { data: ledgerData } = await supabase
    .from("ledger_entries")
    .select("id, fund_id, entry_type, amount, created_at, reverses_entry_id")
    .eq("association_id", associationId)
    .lt("created_at", end)
    .order("created_at", { ascending: true })
    .limit(20000);
  const entries = (ledgerData ?? []) as unknown as LedgerRow[];

  const byFund = new Map<string, FundYearRow>();
  for (const f of funds) {
    byFund.set(f.id, {
      fundId: f.id,
      name: f.name,
      fundType: f.fund_type,
      opening: 0,
      duesBilled: 0,
      lateFees: 0,
      paymentsCollected: 0,
      expenses: 0,
      other: 0,
      closing: 0,
    });
  }
  // A reversal entry names the entry it undoes (reverses_entry_id
  // is always set on reversals — migration 03 check constraint);
  // resolving the target's type decides where the reversal lands.
  const typeById = new Map(entries.map((e) => [e.id, e.entry_type]));
  for (const e of entries) {
    const row = byFund.get(e.fund_id);
    if (!row) continue;
    const amount = toNumber(e.amount);
    if (e.entry_type === "opening_balance" || e.created_at < start) {
      row.opening += amount;
      continue;
    }
    switch (e.entry_type) {
      case "dues_charge":
        row.duesBilled += amount;
        break;
      case "late_fee":
        row.lateFees += amount;
        break;
      case "payment":
        // Memo column only — never in the closing formula (see the
        // note at the top of this file).
        row.paymentsCollected += -amount;
        break;
      case "expense":
        row.expenses += -amount;
        break;
      case "reversal": {
        const targetType = e.reverses_entry_id
          ? typeById.get(e.reverses_entry_id)
          : undefined;
        if (targetType === "payment") {
          // Undoes a collection: the collected memo drops by the
          // same amount (this entry's amount is positive, so
          // subtracting it nets the memo), and the fund's position
          // does not move — the charge is simply owed again.
          row.paymentsCollected += -amount;
        } else {
          row.other += amount;
        }
        break;
      }
      default:
        // transfer / adjustment — shown net, so the columns tie.
        row.other += amount;
    }
  }
  const totals: YearEndData["totals"] = {
    opening: 0,
    duesBilled: 0,
    lateFees: 0,
    paymentsCollected: 0,
    expenses: 0,
    other: 0,
    closing: 0,
  };
  for (const row of byFund.values()) {
    row.opening = round2(row.opening);
    row.duesBilled = round2(row.duesBilled);
    row.lateFees = round2(row.lateFees);
    row.paymentsCollected = round2(row.paymentsCollected);
    row.expenses = round2(row.expenses);
    row.other = round2(row.other);
    row.closing = round2(
      row.opening + row.duesBilled + row.lateFees - row.expenses + row.other,
    );
    totals.opening += row.opening;
    totals.duesBilled += row.duesBilled;
    totals.lateFees += row.lateFees;
    totals.paymentsCollected += row.paymentsCollected;
    totals.expenses += row.expenses;
    totals.other += row.other;
    totals.closing += row.closing;
  }
  for (const k of Object.keys(totals) as (keyof typeof totals)[]) {
    totals[k] = round2(totals[k]);
  }

  const { data: expensesData } = await supabase
    .from("expenses")
    .select("vendor, category, amount")
    .eq("association_id", associationId)
    .gte("expense_date", `${year}-01-01`)
    .lte("expense_date", `${year}-12-31`)
    .is("reversal_entry_id", null);
  const expenseRows = (expensesData ?? []) as unknown as {
    vendor: string | null;
    category: string;
    amount: number | string;
  }[];
  const groupTotals = (
    keyOf: (r: (typeof expenseRows)[number]) => string,
  ): Map<string, { count: number; total: number }> => {
    const map = new Map<string, { count: number; total: number }>();
    for (const r of expenseRows) {
      const key = keyOf(r);
      const cur = map.get(key) ?? { count: 0, total: 0 };
      cur.count += 1;
      cur.total += toNumber(r.amount);
      map.set(key, cur);
    }
    return map;
  };
  const vendorMap = groupTotals(
    (r) => r.vendor?.trim() || "(no vendor named)",
  );
  const categoryMap = groupTotals((r) => r.category || "general");

  const { data: reserveData } = await supabase
    .from("association_reserve_status")
    .select("required_total, percent_funded, reserve_balance")
    .eq("association_id", associationId)
    .maybeSingle();
  const reserveRow = reserveData as {
    required_total: number | string | null;
    percent_funded: number | string | null;
    reserve_balance: number | string | null;
  } | null;

  const { data: yearChargesData } = await supabase
    .from("charges")
    .select("id, amount")
    .eq("association_id", associationId)
    .gte("due_date", `${year}-01-01`)
    .lte("due_date", `${year}-12-31`);
  const yearCharges = (yearChargesData ?? []) as unknown as {
    id: string;
    amount: number | string;
  }[];
  const balances = await getChargeBalances(supabase, yearCharges);
  let unpaid = 0;
  let unpaidCount = 0;
  for (const c of yearCharges) {
    const b = balances.get(c.id)?.balance ?? 0;
    if (b > 0) {
      unpaid += b;
      unpaidCount += 1;
    }
  }

  return {
    year,
    associationName: assoc?.display_name ?? assoc?.legal_name ?? "Association",
    funds: [...byFund.values()],
    totals,
    expensesByVendor: [...vendorMap.entries()]
      .map(([vendor, v]) => ({ vendor, count: v.count, total: round2(v.total) }))
      .sort((a, b) => b.total - a.total),
    expensesByCategory: [...categoryMap.entries()]
      .map(([category, v]) => ({
        category,
        count: v.count,
        total: round2(v.total),
      }))
      .sort((a, b) => b.total - a.total),
    reserve: {
      requiredTotal:
        reserveRow?.required_total != null
          ? toNumber(reserveRow.required_total)
          : null,
      percentFunded:
        reserveRow?.percent_funded != null
          ? toNumber(reserveRow.percent_funded)
          : null,
      balance:
        reserveRow?.reserve_balance != null
          ? toNumber(reserveRow.reserve_balance)
          : null,
    },
    unpaidOnYearCharges: round2(unpaid),
    unpaidChargeCount: unpaidCount,
  };
}
