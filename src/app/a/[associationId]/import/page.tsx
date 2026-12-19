import Link from "next/link";
import { notFound } from "next/navigation";
import { createClient } from "@/lib/supabase/server";
import { getBoardMembership } from "@/lib/associations";
import type { ImportBatch } from "@/lib/types";
import ImportWizard from "./ImportWizard";

const STATUS_LABEL: Record<ImportBatch["status"], string> = {
  in_review: "In review",
  signed_off: "Signed off — ready to commit",
  committed: "Committed to the books",
  rejected: "Rejected",
};

export default async function ImportPage({
  params,
}: {
  params: Promise<{ associationId: string }>;
}) {
  const { associationId } = await params;

  const board = await getBoardMembership(associationId);
  if (!board) notFound();

  const supabase = await createClient();
  const { data } = await supabase
    .from("import_batches")
    .select(
      "id, association_id, source, file_name, status, total_rows, error_rows, warning_rows, treasurer_signoff_at, signed_off_by_user_id, committed_at, created_at",
    )
    .eq("association_id", associationId)
    .order("created_at", { ascending: false });
  const batches = (data ?? []) as ImportBatch[];

  return (
    <>
      <h1>Import roster</h1>
      <p className="muted" style={{ maxWidth: "720px" }}>
        The safe way to bring a spreadsheet association onto DuesLedger:
        upload → review every row → treasurer sign-off → commit. Opening
        balances do not exist in the books until the sign-off and commit
        steps are done, in that order.
      </p>

      <ImportWizard associationId={associationId} />

      {batches.length > 0 ? (
        <div className="card">
          <h2>Import batches</h2>
          <table>
            <thead>
              <tr>
                <th>File</th>
                <th>Staged</th>
                <th>Rows</th>
                <th>Errors</th>
                <th>Status</th>
                <th></th>
              </tr>
            </thead>
            <tbody>
              {batches.map((b) => (
                <tr key={b.id}>
                  <td>{b.file_name ?? "(unnamed)"}</td>
                  <td>{new Date(b.created_at).toLocaleDateString()}</td>
                  <td>{b.total_rows}</td>
                  <td>
                    {b.error_rows > 0 ? (
                      <span className="badge error">{b.error_rows}</span>
                    ) : (
                      0
                    )}
                  </td>
                  <td>
                    <span
                      className={
                        "badge " +
                        (b.status === "committed"
                          ? "ok"
                          : b.status === "rejected"
                            ? "error"
                            : b.status === "signed_off"
                              ? "warn"
                              : "")
                      }
                    >
                      {STATUS_LABEL[b.status]}
                    </span>
                  </td>
                  <td>
                    <Link href={`/a/${associationId}/import/${b.id}`}>
                      Review →
                    </Link>
                  </td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      ) : null}
    </>
  );
}
