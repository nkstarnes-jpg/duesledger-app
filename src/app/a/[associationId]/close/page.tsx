import { notFound } from "next/navigation";
import { createClient } from "@/lib/supabase/server";
import { getBoardMembership } from "@/lib/associations";
import { formatMoney, toNumber } from "@/lib/format";
import { getChargeBalances } from "@/lib/charges";
import type { FundBalance } from "@/lib/types";
import { closeAssociation } from "./actions";

export default async function ClosePage({
  params,
  searchParams,
}: {
  params: Promise<{ associationId: string }>;
  searchParams: Promise<{ error?: string }>;
}) {
  const { associationId } = await params;
  const { error } = await searchParams;

  const board = await getBoardMembership(associationId);
  if (!board) notFound();

  const supabase = await createClient();
  const { data: association } = await supabase
    .from("associations")
    .select("legal_name, display_name, unit_count")
    .eq("id", associationId)
    .maybeSingle();
  if (!association) notFound();

  // What a closing association actually holds is CASH
  // (fund_cash_balances); what owners still owe is its own line, from
  // the same shared charge-balance computation as Home and Dues. (The
  // closure record the close itself writes keeps the final book
  // balances — that is the permanent record, and the export in Step 1
  // carries the full books.)
  const { data: balancesData } = await supabase
    .from("fund_cash_balances")
    .select("association_id, fund_id, fund_type, name, balance")
    .eq("association_id", associationId)
    .is("parent_fund_id", null);
  const balances = (balancesData ?? []) as unknown as FundBalance[];

  const { data: chargesData } = await supabase
    .from("charges")
    .select("id, amount")
    .eq("association_id", associationId);
  const allCharges = (chargesData ?? []) as unknown as {
    id: string;
    amount: number;
  }[];
  const chargeBalances = await getChargeBalances(supabase, allCharges);
  const owedByOwners = allCharges.reduce(
    (sum, c) => sum + Math.max(chargeBalances.get(c.id)?.balance ?? 0, 0),
    0,
  );

  const closeBound = closeAssociation.bind(null, associationId);

  return (
    <>
      <h1>Close this association</h1>
      <p className="muted">
        For an association that is dissolving, merging, or moving to a
        manager — and for clearing out a test association. Closing is{" "}
        <strong>permanent</strong>: the roster, charges, ledger, payments,
        documents, votes, and every other record for this association
        are deleted, and there is no undo.
      </p>
      {error ? <div className="notice error">{error}</div> : null}

      <div className="card">
        <h2>What will be deleted</h2>
        <p>
          <strong>{association.legal_name}</strong> ·{" "}
          {association.unit_count} unit
          {association.unit_count === 1 ? "" : "s"}
        </p>
        <table>
          <tbody>
            {balances.map((b) => (
              <tr key={b.fund_id}>
                <td>{b.name}</td>
                <td>Cash {formatMoney(toNumber(b.balance))}</td>
              </tr>
            ))}
          </tbody>
        </table>
        <p>
          <strong>Owed by owners: {formatMoney(owedByOwners)}</strong>
        </p>
        <p className="small muted">
          Cash above is money that has actually arrived and not yet
          gone out. What owners still owe is listed separately — it is
          not counted as cash, and closing does not collect it. If a
          fund still holds money, the association&rsquo;s own process —
          refunds to owners, final bills, the dissolution vote your
          documents require — comes first. DuesLedger never holds the
          money itself, so nothing here moves funds; this only closes
          the books.
        </p>
      </div>

      <div className="card">
        <h2>Step 1 — download the final export</h2>
        <p className="muted">
          The export is the complete handover packet — roster, ledger,
          fund balances, documents index, board and billing state —
          frozen from the live books. Keep it with the association&rsquo;s
          permanent records; after closing, it is the only copy.
        </p>
        <div className="btn-row">
          <a
            className="btn"
            href={`/a/${associationId}/export/download?scope=full`}
            download
          >
            Download the final export (ZIP)
          </a>
        </div>
      </div>

      <div className="card">
        <h2>Step 2 — confirm and close</h2>
        <form action={closeBound}>
          <label style={{ fontWeight: 400 }}>
            <input
              type="checkbox"
              name="export_downloaded"
              required
              style={{ width: "auto", marginRight: "0.5rem" }}
            />
            I downloaded the final export and understand this deletion is
            permanent.
          </label>
          <label htmlFor="confirmation_name">
            Type the association&rsquo;s legal name exactly as on file:{" "}
            <strong>{association.legal_name}</strong>
          </label>
          <input
            id="confirmation_name"
            name="confirmation_name"
            type="text"
            required
            autoComplete="off"
            placeholder={association.legal_name}
          />
          <div className="btn-row">
            <button className="btn danger" type="submit">
              Close this association permanently
            </button>
          </div>
        </form>
        <p className="small muted">
          How it works: the close runs as one guarded database operation
          — it writes a final export and a closure record first, then
          deletes under the ledger&rsquo;s own safeguards (they are never
          switched off). A closure record (name, date, who closed it,
          final balances) is kept for the person who closed it.
        </p>
      </div>
    </>
  );
}
