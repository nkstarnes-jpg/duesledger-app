import { NextResponse } from "next/server";
import { createClient } from "@/lib/supabase/server";
import { getBoardMembership } from "@/lib/associations";
import { getYearEndData } from "@/lib/year-end";
import { buildZip, type ZipEntry } from "@/lib/zip";

// The year-end packet download: one ZIP with the formatted summary
// (the same numbers the year-end page shows) plus the CSVs a CPA
// actually works from — expenses by vendor and by category, the
// year's charges and payments, and the year's ledger entries.
// Labeled plainly as records for preparing Form 1120-H: not a filled
// form, not a filing, not tax advice.

function csvCell(value: unknown): string {
  if (value === null || value === undefined) return "";
  const text =
    typeof value === "object" ? JSON.stringify(value) : String(value);
  return /[",\n]/.test(text) ? `"${text.replace(/"/g, '""')}"` : text;
}

function toCsv(rows: Array<Record<string, unknown>>): string {
  if (rows.length === 0) return "";
  const columns: string[] = [];
  for (const row of rows) {
    for (const key of Object.keys(row)) {
      if (!columns.includes(key)) columns.push(key);
    }
  }
  const lines = [columns.join(",")];
  for (const row of rows) {
    lines.push(columns.map((c) => csvCell(row[c])).join(","));
  }
  return lines.join("\n") + "\n";
}

export async function GET(
  request: Request,
  { params }: { params: Promise<{ associationId: string }> },
) {
  const { associationId } = await params;
  const membership = await getBoardMembership(associationId);
  if (!membership) {
    return NextResponse.json(
      { error: "Only board members can download the year-end packet." },
      { status: 403 },
    );
  }

  const url = new URL(request.url);
  const thisYear = new Date().getFullYear();
  const year = Math.min(
    Math.max(Number(url.searchParams.get("year")) || thisYear, 2020),
    thisYear + 1,
  );

  const supabase = await createClient();
  const data = await getYearEndData(supabase, associationId, year);
  const t = data.totals;
  const money = (n: number) => `$${n.toFixed(2)}`;

  const summary = [
    `Year-end packet — ${data.associationName} — ${year}`,
    `Generated: ${new Date().toISOString()}`,
    "",
    "FOR YOUR CPA: these are the association's bookkeeping records for",
    "the year, prepared from the DuesLedger books. A CPA or tax preparer",
    "uses them to prepare Form 1120-H (U.S. Income Tax Return for",
    "Homeowners Associations). This packet is NOT a filled tax form,",
    "nothing in it has been filed, and it is not tax advice.",
    "",
    "The year in one view (all funds):",
    `  Started ${year}:        ${money(t.opening)}`,
    `  Dues billed:            ${money(t.duesBilled)}`,
    `  Late fees:              ${money(t.lateFees)}`,
    `  Payments collected:     ${money(t.paymentsCollected)}`,
    `  Expenses:               ${money(t.expenses)}`,
    `  Transfers/corrections:  ${money(t.other)}`,
    `  Ended ${year}:          ${money(t.closing)}`,
    "",
    "Per fund:",
    ...data.funds.map(
      (f) =>
        `  ${f.name}: started ${money(f.opening)}, billed ${money(f.duesBilled + f.lateFees)}, collected ${money(f.paymentsCollected)}, spent ${money(f.expenses)}, ended ${money(f.closing)}`,
    ),
    "Closing balances count both the cash in the bank and what owners still owe the fund.",
    "",
    data.reserve.requiredTotal
      ? `Reserve: ${money(data.reserve.balance ?? 0)} of ${money(data.reserve.requiredTotal)} called for by the study (${data.reserve.percentFunded?.toFixed(1)}% funded).`
      : "Reserve: no reserve study on file.",
    `Still owed on ${year} charges (as of today): ${money(data.unpaidOnYearCharges)} across ${data.unpaidChargeCount} charges.`,
    "",
    "Files in this packet:",
    "  expenses-by-vendor.csv   — every vendor, total paid (1099 reference)",
    "  expenses-by-category.csv — spending grouped by category",
    "  expenses.csv             — every expense, with vendor and category",
    "  charges.csv              — every charge with a due date in the year",
    "  payments.csv             — every payment received in the year",
    "  ledger-entries.csv       — the year's ledger entries (the books)",
  ].join("\n");

  const entries: ZipEntry[] = [{ name: "year-end-summary.txt", content: summary }];
  entries.push({
    name: "expenses-by-vendor.csv",
    content: toCsv(
      data.expensesByVendor.map((v) => ({
        vendor: v.vendor,
        payments: v.count,
        total: v.total.toFixed(2),
      })),
    ),
  });
  entries.push({
    name: "expenses-by-category.csv",
    content: toCsv(
      data.expensesByCategory.map((v) => ({
        category: v.category,
        payments: v.count,
        total: v.total.toFixed(2),
      })),
    ),
  });

  const { data: expenseRows } = await supabase
    .from("expenses")
    .select("expense_date, category, vendor, amount, notes")
    .eq("association_id", associationId)
    .gte("expense_date", `${year}-01-01`)
    .lte("expense_date", `${year}-12-31`)
    .is("reversal_entry_id", null)
    .order("expense_date", { ascending: true });
  entries.push({
    name: "expenses.csv",
    content: toCsv((expenseRows ?? []) as unknown as Record<string, unknown>[]),
  });

  const { data: chargeRows } = await supabase
    .from("charges")
    .select("period, due_date, amount, operating_portion, reserve_portion, status, unit_id")
    .eq("association_id", associationId)
    .gte("due_date", `${year}-01-01`)
    .lte("due_date", `${year}-12-31`)
    .order("due_date", { ascending: true });
  entries.push({
    name: "charges.csv",
    content: toCsv((chargeRows ?? []) as unknown as Record<string, unknown>[]),
  });

  const { data: paymentRows } = await supabase
    .from("payments")
    .select("created_at, method, status, amount, processing_fee, is_autopay, unit_id")
    .eq("association_id", associationId)
    .gte("created_at", `${year}-01-01T00:00:00.000Z`)
    .lt("created_at", `${year + 1}-01-01T00:00:00.000Z`)
    .order("created_at", { ascending: true });
  entries.push({
    name: "payments.csv",
    content: toCsv((paymentRows ?? []) as unknown as Record<string, unknown>[]),
  });

  const { data: ledgerRows } = await supabase
    .from("ledger_entries")
    .select("created_at, entry_type, amount, memo, fund_id, unit_id")
    .eq("association_id", associationId)
    .gte("created_at", `${year}-01-01T00:00:00.000Z`)
    .lt("created_at", `${year + 1}-01-01T00:00:00.000Z`)
    .order("created_at", { ascending: true })
    .limit(20000);
  entries.push({
    name: "ledger-entries.csv",
    content: toCsv((ledgerRows ?? []) as unknown as Record<string, unknown>[]),
  });

  const zip = buildZip(entries);
  return new NextResponse(Buffer.from(zip), {
    headers: {
      "Content-Type": "application/zip",
      "Content-Disposition": `attachment; filename="duesledger-year-end-${year}.zip"`,
    },
  });
}
