import { notFound } from "next/navigation";
import { createClient } from "@/lib/supabase/server";
import { getBoardMembership } from "@/lib/associations";
import type { AssociationExport } from "@/lib/types";
import Link from "next/link";
import DownloadButtons from "./DownloadButtons";

// The standalone handover export (checklist #6): the association's
// whole world — units, owners, the full ledger, balances, document
// index, deadlines — as one ZIP of CSVs, generated from the live
// books and frozen on an exports row. This is the same machinery
// close_association uses for its final export, offered any time:
// a treasurer leaving mid-year hands over exactly this file.
export default async function ExportPage({
  params,
  searchParams,
}: {
  params: Promise<{ associationId: string }>;
  searchParams: Promise<{ notice?: string }>;
}) {
  const { associationId } = await params;
  const { notice } = await searchParams;

  const board = await getBoardMembership(associationId);
  if (!board) notFound();

  const supabase = await createClient();
  const { data } = await supabase
    .from("exports")
    .select(
      "id, association_id, requested_by_user_id, scope, format, generated_at, download_expires_at",
    )
    .eq("association_id", associationId)
    .order("generated_at", { ascending: false })
    .limit(10);
  const exports = (data ?? []) as unknown as Array<
    Omit<AssociationExport, "payload">
  >;

  return (
    <>
      <h1>Export &amp; handover</h1>
      <p className="muted">
        One file with everything: units, owners, dues schedules,
        charges, payments, the complete ledger, fund balances, the
        document index, and the compliance calendar — as CSVs in a
        ZIP, with a plain-text summary. Generated from the live books
        at click time and frozen, so the file you hand over is the
        file that stays on record here. Your data is yours: this works
        the same on day one and on the day you leave.
      </p>
      {notice ? <div className="notice info">{notice}</div> : null}

      <div className="card">
        <h2 style={{ marginTop: 0 }}>Year-end packet for your CPA</h2>
        <p className="muted">
          The year&rsquo;s numbers in one packet — what each fund
          started and ended with, what was collected, what was spent
          and to whom — formatted for the annual meeting, with the
          vendor totals a CPA asks about. It is the records your CPA
          prepares Form 1120-H from; it is not a filled tax form.
        </p>
        <div className="btn-row">
          <Link className="btn secondary" href={`/a/${associationId}/year-end`}>
            Open the year-end packet
          </Link>
        </div>
      </div>

      <div className="card">
        <h2 style={{ marginTop: 0 }}>Download a fresh export</h2>
        <DownloadButtons associationId={associationId} />
        <p className="small muted">
          Both scopes carry the same complete sections today; the
          handover scope is recorded as a handover on the export log.
          The summary inside prints cleanly to PDF from any viewer.
        </p>
      </div>

      <div className="card">
        <h2 style={{ marginTop: 0 }}>Export log</h2>
        {exports.length === 0 ? (
          <p className="muted">No exports generated yet.</p>
        ) : (
          <table>
            <thead>
              <tr>
                <th>Generated</th>
                <th>Scope</th>
                <th>Download window</th>
                <th></th>
              </tr>
            </thead>
            <tbody>
              {exports.map((e) => {
                const expired =
                  new Date(e.download_expires_at).getTime() < Date.now();
                return (
                  <tr key={e.id}>
                    <td className="small">
                      {new Date(e.generated_at).toLocaleString("en-US", {
                        timeZoneName: "short",
                      })}
                    </td>
                    <td>{e.scope.replace("_", " ")}</td>
                    <td className="small">
                      {expired
                        ? "expired — generate a fresh one"
                        : `until ${new Date(
                            e.download_expires_at,
                          ).toLocaleDateString("en-US")}`}
                    </td>
                    <td>
                      {expired ? null : (
                        <a
                          href={`/a/${associationId}/export/download?export_id=${e.id}`}
                        >
                          Download again
                        </a>
                      )}
                    </td>
                  </tr>
                );
              })}
            </tbody>
          </table>
        )}
      </div>
    </>
  );
}
