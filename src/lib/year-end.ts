import { createClient } from "@/lib/supabase/server";
import { getChargeBalances } from "@/lib/charges";
import { toNumber } from "@/lib/format";

// The year-end packet computation — one place, used by the year-end
// page (the formatted summary a board reads at the annual meeting)
// and by its ZIP download (the same numbers as CSVs for the CPA).
//
// Everything ties to the ledger by construction:
//   opening balance (per fund) = Σ ledger entries posted before Jan 1
//   closing balance (per fund) = opening + Σ entries posted in the year
// so the packet can never disagree with the books — it IS the books,
// grouped. Entry signs follow the ledger convention (charges and
// late fees positive, payments and expenses negative); the packet
// presents them as positive amounts in plain columns.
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
  fund_id: string;
  entry_type: string;
  amount: number | string;
  created_at: string;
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
    .select("fund_id, entry_type, amount, created_at")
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
  for (const e of entries) {
    const row = byFund.get(e.fund_id);
    if (!row) continue;
    const amount = toNumber(e.amount);
    if (e.created_at < start) {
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
        row.paymentsCollected += -amount;
        break;
      case "expense":
        row.expenses += -amount;
        break;
      default:
        // transfer / adjustment / reversal / opening_balance posted
        // inside the year — shown net, so the columns still tie.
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
      row.opening +
        row.duesBilled +
        row.lateFees -
        row.paymentsCollected -
        row.expenses +
        row.other,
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
