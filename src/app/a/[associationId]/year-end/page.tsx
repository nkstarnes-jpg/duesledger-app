import Link from "next/link";
import { notFound } from "next/navigation";
import { createClient } from "@/lib/supabase/server";
import { getBoardMembership } from "@/lib/associations";
import { getYearEndData, type FundYearRow } from "@/lib/year-end";
import { formatMoney } from "@/lib/format";

// The year-end packet: the annual meeting's numbers and the CPA's
// starting point, in one place. The summary below is formatted to
// read aloud at the meeting; the ZIP carries the same numbers as
// CSVs, labeled as what they are — the association's records, from
// which a CPA prepares Form 1120-H. DuesLedger does not prepare or
// file tax forms, and nothing here is tax advice.

export default async function YearEndPage({
  params,
  searchParams,
}: {
  params: Promise<{ associationId: string }>;
  searchParams: Promise<{ year?: string }>;
}) {
  const { associationId } = await params;
  const { year: yearParam } = await searchParams;
  const board = await getBoardMembership(associationId);
  if (!board) notFound();

  const thisYear = new Date().getFullYear();
  const year = Math.min(
    Math.max(Number(yearParam) || thisYear, 2020),
    thisYear + 1,
  );
  const supabase = await createClient();
  const data = await getYearEndData(supabase, associationId, year);
  const t = data.totals;

  const fundRow = (r: FundYearRow) => (
    <tr key={r.fundId}>
      <td>{r.name}</td>
      <td>{formatMoney(r.opening)}</td>
      <td>{formatMoney(r.duesBilled + r.lateFees)}</td>
      <td>{formatMoney(r.paymentsCollected)}</td>
      <td>{formatMoney(r.expenses)}</td>
      <td>{formatMoney(r.closing)}</td>
    </tr>
  );

  return (
    <>
      <div className="no-print">
        <h1>Year-end packet for your CPA</h1>
        <p className="muted">
          The year&rsquo;s numbers, straight from the books: what each
          fund started and ended with, what was collected, what was
          spent and to whom. Hand the download to your CPA — it is the
          records they prepare your Form 1120-H from. It is not a
          filled tax form, and it is not tax advice.
        </p>
        <p className="small muted">
          Year:{" "}
          {[thisYear - 1, thisYear].map((y) => (
            <Link
              key={y}
              href={`/a/${associationId}/year-end?year=${y}`}
              style={{
                marginRight: "0.75rem",
                fontWeight: y === year ? 700 : 400,
              }}
            >
              {y}
            </Link>
          ))}
        </p>
        <div className="btn-row">
          <a
            className="btn"
            href={`/a/${associationId}/year-end/download?year=${year}`}
          >
            Download the {year} packet (ZIP)
          </a>
          <Link className="btn secondary" href={`/a/${associationId}/export`}>
            Full export instead
          </Link>
        </div>
      </div>

      <div className="card">
        <h2 style={{ marginTop: 0 }}>
          {data.associationName} — {year} in one page
        </h2>
        <table>
          <thead>
            <tr>
              <th>Fund</th>
              <th>Started {year}</th>
              <th>Dues billed</th>
              <th>Collected</th>
              <th>Spent</th>
              <th>Ended {year}</th>
            </tr>
          </thead>
          <tbody>
            {data.funds.map(fundRow)}
            <tr>
              <td>
                <strong>All funds</strong>
              </td>
              <td>
                <strong>{formatMoney(t.opening)}</strong>
              </td>
              <td>
                <strong>{formatMoney(t.duesBilled + t.lateFees)}</strong>
              </td>
              <td>
                <strong>{formatMoney(t.paymentsCollected)}</strong>
              </td>
              <td>
                <strong>{formatMoney(t.expenses)}</strong>
              </td>
              <td>
                <strong>{formatMoney(t.closing)}</strong>
              </td>
            </tr>
          </tbody>
        </table>
        <p className="small muted">
          Closing balances count both the cash in the bank and what
          owners still owe the fund.
        </p>
        <p className="small muted">
          “Dues billed” includes late fees of {formatMoney(t.lateFees)}.
          Transfers between funds and corrections are inside the
          started/ended figures, so every column ties to the ledger.
        </p>

        <h3>Reserve fund</h3>
        {data.reserve.requiredTotal ? (
          <p>
            The reserve holds {formatMoney(data.reserve.balance ?? 0)} of
            the {formatMoney(data.reserve.requiredTotal)} your reserve
            study calls for —{" "}
            <strong>
              {data.reserve.percentFunded != null
                ? `${data.reserve.percentFunded.toFixed(1)}% funded`
                : ""}
            </strong>
            .
          </p>
        ) : (
          <p className="muted">
            No reserve study on file yet, so there is no percent-funded
            figure. Add the study under Reserves and this line fills in.
          </p>
        )}

        <h3>Still owed</h3>
        <p>
          {data.unpaidChargeCount === 0
            ? `Every ${year} charge has been paid.`
            : `${formatMoney(data.unpaidOnYearCharges)} is still owed on ${data.unpaidChargeCount} charge${data.unpaidChargeCount === 1 ? "" : "s"} from ${year} (as of today).`}
        </p>

        <h3>Biggest vendors in {year}</h3>
        {data.expensesByVendor.length === 0 ? (
          <p className="muted">No expenses recorded in {year}.</p>
        ) : (
          <table>
            <thead>
              <tr>
                <th>Vendor</th>
                <th>Payments</th>
                <th>Total</th>
              </tr>
            </thead>
            <tbody>
              {data.expensesByVendor.slice(0, 10).map((v) => (
                <tr key={v.vendor}>
                  <td>{v.vendor}</td>
                  <td>{v.count}</td>
                  <td>{formatMoney(v.total)}</td>
                </tr>
              ))}
            </tbody>
          </table>
        )}
        <p className="small muted">
          Vendor totals are the numbers a CPA asks about for 1099
          reporting; the full list, plus expenses by category, is in
          the download.
        </p>
      </div>
    </>
  );
}
