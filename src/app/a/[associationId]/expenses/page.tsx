import Link from "next/link";
import { notFound } from "next/navigation";
import { createClient } from "@/lib/supabase/server";
import { getBoardMembership } from "@/lib/associations";
import { formatMoney, toNumber } from "@/lib/format";
import type {
  AssociationDocument,
  Expense,
  Fund,
  FundBalance,
} from "@/lib/types";
import { recordExpense, reverseExpense } from "./actions";
import DocumentUpload from "../documents/upload";

const CATEGORIES = [
  "landscaping",
  "utilities",
  "insurance",
  "repairs",
  "maintenance",
  "legal",
  "accounting",
  "management",
  "supplies",
  "roof",
  "reserves_project",
  "general",
  "other",
];

export default async function ExpensesPage({
  params,
  searchParams,
}: {
  params: Promise<{ associationId: string }>;
  searchParams: Promise<{ error?: string; notice?: string }>;
}) {
  const { associationId } = await params;
  const { error, notice } = await searchParams;

  const board = await getBoardMembership(associationId);
  if (!board) notFound();

  const supabase = await createClient();

  const { data: fundsData } = await supabase
    .from("funds")
    .select("id, association_id, fund_type, name, parent_fund_id, is_system, created_at")
    .eq("association_id", associationId)
    .is("parent_fund_id", null)
    .order("fund_type", { ascending: true });
  const funds = (fundsData ?? []) as unknown as Fund[];
  const fundById = new Map(funds.map((f) => [f.id, f]));

  // The balance next to each fund is CASH (fund_cash_balances) —
  // the money actually in the fund to spend, not what has been billed.
  const { data: balancesData } = await supabase
    .from("fund_cash_balances")
    .select("association_id, fund_id, fund_type, name, balance")
    .eq("association_id", associationId);
  const balanceByFund = new Map(
    ((balancesData ?? []) as unknown as FundBalance[]).map((b) => [
      b.fund_id,
      toNumber(b.balance),
    ]),
  );

  const { data: expensesData } = await supabase
    .from("expenses")
    .select(
      "id, association_id, fund_id, amount, category, vendor, expense_date, notes, receipt_document_id, ledger_entry_id, reversal_entry_id, created_by_user_id, created_at",
    )
    .eq("association_id", associationId)
    .order("expense_date", { ascending: false })
    .limit(100);
  const expenses = (expensesData ?? []) as unknown as Expense[];

  // Documents that can serve as receipts: anything in the vault.
  const { data: docsData } = await supabase
    .from("documents")
    .select("id, title, category")
    .eq("association_id", associationId)
    .order("posted_at", { ascending: false });
  const documents = (docsData ?? []) as unknown as Pick<
    AssociationDocument,
    "id" | "title" | "category"
  >[];
  const docTitle = new Map(documents.map((d) => [d.id, d.title]));

  const recordBound = recordExpense.bind(null, associationId);
  const reverseBound = reverseExpense.bind(null, associationId);

  const today = new Date().toISOString().slice(0, 10);

  return (
    <>
      <h1>Money out</h1>
      <p className="muted">
        Money out, recorded against the fund it came from. Every expense
        lands in the ledger as its own entry — balances move because the
        ledger says so. A mistake is fixed by reversing the expense
        (which posts an offsetting entry), never by editing history.
        Receipt photos go into the{" "}
        <Link href={`/a/${associationId}/documents`}>documents vault</Link>{" "}
        first, then attach here.
      </p>
      {error ? <div className="notice error">{error}</div> : null}
      {notice ? <div className="notice info">{notice}</div> : null}

      <div className="grid">
        <div className="card">
          <h2>Record an expense</h2>
          <form action={recordBound}>
            <label htmlFor="fund_id">Fund</label>
            <select id="fund_id" name="fund_id" required defaultValue="">
              <option value="" disabled>
                Pick a fund…
              </option>
              {funds.map((f) => (
                <option key={f.id} value={f.id}>
                  {f.name} — cash balance{" "}
                  {formatMoney(balanceByFund.get(f.id) ?? 0)}
                </option>
              ))}
            </select>
            <label htmlFor="amount">Amount</label>
            <input
              id="amount"
              name="amount"
              type="number"
              step="0.01"
              min="0.01"
              required
              placeholder="450.00"
            />
            <label htmlFor="category">Category</label>
            <select id="category" name="category" defaultValue="general">
              {CATEGORIES.map((c) => (
                <option key={c} value={c}>
                  {c.replace("_", " ")}
                </option>
              ))}
            </select>
            <label htmlFor="vendor">Vendor / payee</label>
            <input id="vendor" name="vendor" type="text" />
            <label htmlFor="expense_date">Date</label>
            <input
              id="expense_date"
              name="expense_date"
              type="date"
              defaultValue={today}
            />
            <label htmlFor="receipt_document_id">Receipt (optional)</label>
            <select
              id="receipt_document_id"
              name="receipt_document_id"
              defaultValue=""
            >
              <option value="">No receipt attached</option>
              {documents.map((d) => (
                <option key={d.id} value={d.id}>
                  {d.title}
                </option>
              ))}
            </select>
            <label htmlFor="notes">Notes (optional)</label>
            <input id="notes" name="notes" type="text" />
            <div className="btn-row">
              <button className="btn" type="submit">
                Record expense
              </button>
            </div>
          </form>
        </div>

        <div className="card">
          <h2>Upload a receipt photo</h2>
          <p className="muted small">
            Snap the receipt, upload it here, then pick it in the
            receipt list on the expense form. It lands in the vault as a
            board-only document.
          </p>
          <DocumentUpload associationId={associationId} />
        </div>
      </div>

      <div className="card">
        <h2>Expense history ({expenses.length})</h2>
        {expenses.length === 0 ? (
          <p className="muted">No expenses recorded yet.</p>
        ) : (
          <table>
            <thead>
              <tr>
                <th>Date</th>
                <th>Fund</th>
                <th>Category</th>
                <th>Vendor</th>
                <th>Amount</th>
                <th>Receipt</th>
                <th></th>
              </tr>
            </thead>
            <tbody>
              {expenses.map((e) => (
                <tr key={e.id}>
                  <td className="small">{e.expense_date}</td>
                  <td>{fundById.get(e.fund_id)?.name ?? ""}</td>
                  <td>{e.category.replace("_", " ")}</td>
                  <td>
                    {e.vendor ?? ""}
                    {e.notes ? (
                      <div className="small muted">{e.notes}</div>
                    ) : null}
                  </td>
                  <td>{formatMoney(e.amount)}</td>
                  <td className="small">
                    {e.receipt_document_id ? (
                      <a
                        href={`/a/${associationId}/documents/${e.receipt_document_id}/download`}
                      >
                        {docTitle.get(e.receipt_document_id) ?? "Receipt"}
                      </a>
                    ) : (
                      <span className="muted">—</span>
                    )}
                  </td>
                  <td>
                    {e.reversal_entry_id ? (
                      <span className="badge warn">reversed</span>
                    ) : (
                      <details>
                        <summary>Reverse</summary>
                        <form action={reverseBound}>
                          <input
                            type="hidden"
                            name="expense_id"
                            value={e.id}
                          />
                          <label>
                            Reason
                            <input
                              type="text"
                              name="reason"
                              placeholder="e.g. wrong amount — re-entered below"
                            />
                          </label>
                          <div className="btn-row">
                            <button className="btn danger" type="submit">
                              Reverse this expense
                            </button>
                          </div>
                          <p className="small muted">
                            Posts an offsetting entry; the original stays
                            on the books.
                          </p>
                        </form>
                      </details>
                    )}
                  </td>
                </tr>
              ))}
            </tbody>
          </table>
        )}
      </div>
    </>
  );
}
