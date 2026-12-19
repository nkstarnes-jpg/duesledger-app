import { notFound } from "next/navigation";
import { createClient } from "@/lib/supabase/server";
import { getBoardMembership } from "@/lib/associations";
import type { AssociationDocument } from "@/lib/types";
import { deleteDocument, setDocumentVisibility } from "./actions";
import DocumentUpload from "./upload";

const DOC_LABELS: Record<string, string> = {
  declaration: "Declaration / CC&Rs",
  bylaws: "Bylaws",
  rules: "Rules",
  budget: "Budget",
  financial_report: "Financial report",
  minutes: "Minutes",
  agenda: "Agenda",
  notice: "Notice",
  insurance: "Insurance",
  contract: "Contract",
  reserve_study: "Reserve study",
  inspection_report: "Inspection report",
  resale_packet: "Resale packet",
  other: "Other",
};

function formatSize(bytes: number | null): string {
  if (bytes == null) return "";
  if (bytes < 1024) return `${bytes} B`;
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(0)} KB`;
  return `${(bytes / (1024 * 1024)).toFixed(1)} MB`;
}

export default async function DocumentsPage({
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
  const { data: docsData } = await supabase
    .from("documents")
    .select(
      "id, association_id, category, title, storage_key, file_name, content_type, size_bytes, visibility, posted_at, redacted, redaction_attested_at, uploaded_by_user_id, created_at",
    )
    .eq("association_id", associationId)
    .order("posted_at", { ascending: false });
  const documents = (docsData ?? []) as unknown as AssociationDocument[];

  const visibilityBound = setDocumentVisibility.bind(null, associationId);
  const deleteBound = deleteDocument.bind(null, associationId);

  return (
    <>
      <h1>Papers</h1>
      <p className="muted">
        The association&rsquo;s records vault — bylaws and CC&amp;Rs,
        budgets, minutes, insurance, the reserve study, contracts.
        Everything starts board-only. Publishing a document to owners
        requires the redaction attestation: owner records can carry bank
        details and personal information, and owners should only ever see
        a copy a board member has reviewed.
      </p>
      {error ? <div className="notice error">{error}</div> : null}
      {notice ? <div className="notice info">{notice}</div> : null}

      <div className="card">
        <h2>Add a document</h2>
        <DocumentUpload associationId={associationId} />
      </div>

      <div className="card">
        <h2>Vault ({documents.length})</h2>
        {documents.length === 0 ? (
          <p className="muted">Nothing in the vault yet.</p>
        ) : (
          <table>
            <thead>
              <tr>
                <th>Document</th>
                <th>Kind</th>
                <th>File</th>
                <th>Visible to</th>
                <th></th>
              </tr>
            </thead>
            <tbody>
              {documents.map((d) => (
                <tr key={d.id}>
                  <td>
                    <strong>{d.title}</strong>
                    <div className="small muted">
                      posted{" "}
                      {new Date(d.posted_at).toLocaleDateString("en-US")}
                      {d.visibility === "owners" && d.redaction_attested_at
                        ? ` · redaction attested ${new Date(d.redaction_attested_at).toLocaleDateString("en-US")}`
                        : ""}
                    </div>
                  </td>
                  <td>{DOC_LABELS[d.category] ?? d.category}</td>
                  <td className="small">
                    {d.storage_key ? (
                      <a
                        href={`/a/${associationId}/documents/${d.id}/download`}
                      >
                        {d.file_name ?? "Download"}
                      </a>
                    ) : (
                      <span className="muted">no file</span>
                    )}
                    {d.size_bytes ? (
                      <div className="muted">{formatSize(d.size_bytes)}</div>
                    ) : null}
                  </td>
                  <td>
                    <span
                      className={
                        "badge " + (d.visibility === "owners" ? "ok" : "warn")
                      }
                    >
                      {d.visibility === "owners" ? "Owners" : "Board only"}
                    </span>
                  </td>
                  <td>
                    {d.visibility === "board_only" ? (
                      <details>
                        <summary>Publish to owners</summary>
                        <form action={visibilityBound}>
                          <input
                            type="hidden"
                            name="document_id"
                            value={d.id}
                          />
                          <input
                            type="hidden"
                            name="visibility"
                            value="owners"
                          />
                          <label style={{ fontWeight: 400 }}>
                            <input
                              type="checkbox"
                              name="redaction_attested"
                              required
                              style={{ width: "auto", marginRight: "0.5rem" }}
                            />
                            I attest this document has been reviewed and
                            personal or banking details have been redacted
                            before owners see it.
                          </label>
                          <div className="btn-row">
                            <button className="btn" type="submit">
                              Publish to owners
                            </button>
                          </div>
                        </form>
                      </details>
                    ) : (
                      <form action={visibilityBound}>
                        <input type="hidden" name="document_id" value={d.id} />
                        <input
                          type="hidden"
                          name="visibility"
                          value="board_only"
                        />
                        <button className="btn secondary" type="submit">
                          Unpublish
                        </button>
                      </form>
                    )}
                    <form
                      action={deleteBound}
                      style={{ marginTop: "0.5rem" }}
                    >
                      <input type="hidden" name="document_id" value={d.id} />
                      <button className="btn danger" type="submit">
                        Delete
                      </button>
                    </form>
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
