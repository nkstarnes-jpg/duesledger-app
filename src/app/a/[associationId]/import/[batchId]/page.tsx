import Link from "next/link";
import { notFound } from "next/navigation";
import { createClient } from "@/lib/supabase/server";
import { getBoardMembership } from "@/lib/associations";
import { formatMoney } from "@/lib/format";
import type { ImportBatch, ImportRow } from "@/lib/types";
import { commitBatch, rejectBatch, signOffBatch } from "./actions";

export default async function BatchReviewPage({
  params,
  searchParams,
}: {
  params: Promise<{ associationId: string; batchId: string }>;
  searchParams: Promise<{ error?: string }>;
}) {
  const { associationId, batchId } = await params;
  const { error } = await searchParams;

  const board = await getBoardMembership(associationId);
  if (!board) notFound();

  const supabase = await createClient();

  const { data: batchData } = await supabase
    .from("import_batches")
    .select(
      "id, association_id, source, file_name, status, total_rows, error_rows, warning_rows, treasurer_signoff_at, signed_off_by_user_id, committed_at, created_at",
    )
    .eq("id", batchId)
    .eq("association_id", associationId)
    .maybeSingle();
  const batch = batchData as ImportBatch | null;
  if (!batch) notFound();

  const { data: rowsData } = await supabase
    .from("import_rows")
    .select(
      "id, batch_id, row_number, unit_label, owner_name, email, phone, mailing_address, opening_balance, errors, warnings, created_unit_id, created_owner_id",
    )
    .eq("batch_id", batchId)
    .order("row_number", { ascending: true });
  const rows = (rowsData ?? []) as unknown as ImportRow[];

  const openingTotal = rows.reduce(
    (sum, r) => sum + (r.opening_balance ? Number(r.opening_balance) : 0),
    0,
  );

  const signOffBound = signOffBatch.bind(null, associationId, batchId);
  const commitBound = commitBatch.bind(null, associationId, batchId);
  const rejectBound = rejectBatch.bind(null, associationId, batchId);

  return (
    <>
      <p className="small muted">
        <Link href={`/a/${associationId}/import`}>← All import batches</Link>
      </p>
      <h1>Review import batch</h1>
      <p className="muted">
        {batch.file_name ?? "Uploaded roster"} · staged{" "}
        {new Date(batch.created_at).toLocaleString("en-US", {
          timeZoneName: "short",
        })}{" "}
        · {batch.total_rows}{" "}
        rows · opening balances total {formatMoney(openingTotal)}
      </p>

      {error ? <div className="notice error">{error}</div> : null}

      {batch.status === "in_review" ? (
        <div className="notice warn">
          <strong>Nothing from this batch is in the books yet.</strong> These
          rows are staged. Units, owners, and opening balances are created
          only after a board member signs off <em>and</em> commits — in that
          order.
        </div>
      ) : null}
      {batch.status === "signed_off" ? (
        <div className="notice info">
          Signed off
          {batch.treasurer_signoff_at
            ? ` on ${new Date(batch.treasurer_signoff_at).toLocaleString("en-US", { timeZoneName: "short" })}`
            : ""}
          . Still nothing in the books — committing is the step that posts
          the opening balances.
        </div>
      ) : null}
      {batch.status === "committed" ? (
        <div className="notice info">
          Committed
          {batch.committed_at
            ? ` on ${new Date(batch.committed_at).toLocaleString("en-US", { timeZoneName: "short" })}`
            : ""}
          . The units and owners are on the roster and the opening balances
          are in the ledger as opening-balance entries.
        </div>
      ) : null}
      {batch.status === "rejected" ? (
        <div className="notice error">
          This batch was rejected. Its rows stay here for the record; nothing
          from it was posted.
        </div>
      ) : null}

      <div className="card">
        <table>
          <thead>
            <tr>
              <th>#</th>
              <th>Unit</th>
              <th>Owner</th>
              <th>Email</th>
              <th>Phone</th>
              <th>Opening balance</th>
              <th>Problems</th>
            </tr>
          </thead>
          <tbody>
            {rows.map((r) => (
              <tr
                key={r.id}
                className={
                  r.errors.length > 0
                    ? "row-error"
                    : r.warnings.length > 0
                      ? "row-warning"
                      : undefined
                }
              >
                <td>{r.row_number}</td>
                <td>{r.unit_label ?? "—"}</td>
                <td>{r.owner_name ?? "—"}</td>
                <td>{r.email ?? "—"}</td>
                <td>{r.phone ?? "—"}</td>
                <td>
                  {r.opening_balance !== null && r.opening_balance !== undefined
                    ? formatMoney(Number(r.opening_balance))
                    : "—"}
                </td>
                <td>
                  {r.errors.length === 0 && r.warnings.length === 0 ? (
                    <span className="badge ok">ok</span>
                  ) : (
                    <ul className="problem-list">
                      {r.errors.map((e) => (
                        <li key={e} style={{ color: "var(--error-ink)" }}>
                          {e}
                        </li>
                      ))}
                      {r.warnings.map((w) => (
                        <li key={w}>{w}</li>
                      ))}
                    </ul>
                  )}
                </td>
              </tr>
            ))}
          </tbody>
        </table>
      </div>

      {batch.status === "in_review" ? (
        <div className="card">
          <h2>Confirm the list</h2>
          {batch.error_rows > 0 ? (
            <>
              <p>
                This batch has <strong>{batch.error_rows} error rows</strong>{" "}
                and cannot be signed off. Reject it, fix the spreadsheet,
                and upload a corrected file.
              </p>
              <form action={rejectBound}>
                <div className="btn-row">
                  <button className="btn danger" type="submit">
                    Reject this batch
                  </button>
                </div>
              </form>
            </>
          ) : (
            <form action={signOffBound}>
              <label style={{ fontWeight: 400 }}>
                <input
                  type="checkbox"
                  name="attest"
                  style={{ width: "auto", marginRight: "0.5rem" }}
                />
                I have checked these units, owners, and opening balances
                against our records and they are correct. I understand the
                opening balances will be posted to the ledger exactly as
                shown when this batch is committed.
              </label>
              <div className="btn-row">
                <button className="btn" type="submit">
                  Sign off this batch
                </button>
              </div>
            </form>
          )}
          {batch.error_rows === 0 ? (
            <form action={rejectBound}>
              <div className="btn-row">
                <button className="btn danger" type="submit">
                  Reject this batch instead
                </button>
              </div>
            </form>
          ) : null}
        </div>
      ) : null}

      {batch.status === "signed_off" ? (
        <div className="card">
          <h2>Commit to the books</h2>
          <p>
            Committing creates the units and owners and posts each opening
            balance to the <strong>Operating</strong> fund as an
            opening-balance ledger entry. (A legacy spreadsheet balance
            doesn&rsquo;t say how it splits between operating and reserve,
            so it lands in operating; the board can record an explicit
            transfer later if part of it belongs to reserve.)
          </p>
          <div className="btn-row">
            <form action={commitBound}>
              <button className="btn" type="submit">
                Commit — create roster &amp; post opening balances
              </button>
            </form>
            <form action={rejectBound}>
              <button className="btn danger" type="submit">
                Reject instead
              </button>
            </form>
          </div>
        </div>
      ) : null}

      {batch.status === "committed" ? (
        <div className="btn-row">
          <Link className="btn" href={`/a/${associationId}/roster`}>
            View the roster →
          </Link>
          <Link className="btn secondary" href={`/a/${associationId}`}>
            Back to dashboard
          </Link>
        </div>
      ) : null}
    </>
  );
}
