"use client";

import { useState } from "react";
import { usePathname, useRouter } from "next/navigation";
import { createClient } from "@/lib/supabase/client";
import {
  createDocumentRecord,
  finalizeDocumentUpload,
} from "./actions";

const CATEGORY_OPTIONS: { value: string; label: string }[] = [
  { value: "declaration", label: "Declaration / CC&Rs" },
  { value: "bylaws", label: "Bylaws" },
  { value: "rules", label: "Rules" },
  { value: "budget", label: "Budget" },
  { value: "financial_report", label: "Financial report" },
  { value: "minutes", label: "Minutes" },
  { value: "agenda", label: "Agenda" },
  { value: "notice", label: "Notice" },
  { value: "insurance", label: "Insurance" },
  { value: "contract", label: "Contract" },
  { value: "reserve_study", label: "Reserve study" },
  { value: "inspection_report", label: "Inspection report" },
  { value: "resale_packet", label: "Resale packet" },
  { value: "other", label: "Other" },
];

// Three-step upload: (1) the server action creates the vault row and
// returns the storage key, (2) the browser uploads the file straight to
// the private documents bucket, (3) a second action stamps the row with
// the key + file metadata. New documents start board-only; publishing
// to owners is a separate, attested step on the documents page.
export default function DocumentUpload({
  associationId,
}: {
  associationId: string;
}) {
  const router = useRouter();
  const pathname = usePathname();
  const [title, setTitle] = useState("");
  const [category, setCategory] = useState("minutes");
  const [file, setFile] = useState<File | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);

  async function onSubmit(e: React.FormEvent) {
    e.preventDefault();
    if (!file) {
      setError("Pick a file to upload.");
      return;
    }
    setBusy(true);
    setError(null);

    const created = await createDocumentRecord(associationId, {
      title,
      category,
      fileName: file.name,
    });
    if ("error" in created) {
      setBusy(false);
      setError(created.error);
      return;
    }

    const supabase = createClient();
    const { error: uploadError } = await supabase.storage
      .from("documents")
      .upload(created.storageKey, file, {
        contentType: file.type || undefined,
        upsert: false,
      });
    if (uploadError) {
      setBusy(false);
      setError(
        `The file upload failed (${uploadError.message}). The empty document row was left in the list — delete it and try again.`,
      );
      return;
    }

    const finalized = await finalizeDocumentUpload(associationId, {
      documentId: created.documentId,
      storageKey: created.storageKey,
      fileName: file.name,
      contentType: file.type || null,
      sizeBytes: file.size,
    });
    setBusy(false);
    if ("error" in finalized) {
      setError(finalized.error);
      return;
    }

    // Land on a fresh server render of the page hosting this form
    // (the vault page, or Money out for a receipt) with the
    // confirmation in the URL. A bare router.refresh() left the
    // pre-upload list on screen until a manual reload (Dec 19
    // shakedown); a new URL is never served from the rendered-page
    // cache, so the list re-reads and the new document is in it.
    router.push(
      `${pathname}?notice=` +
        encodeURIComponent("Document uploaded to the vault."),
    );
  }

  return (
    <form onSubmit={onSubmit}>
      {error ? <div className="notice error">{error}</div> : null}
      <label htmlFor="doc-title">Title</label>
      <input
        id="doc-title"
        type="text"
        required
        placeholder="e.g. 2026 Annual Budget, March minutes, Master policy 2026"
        value={title}
        onChange={(e) => setTitle(e.target.value)}
      />
      <label htmlFor="doc-category">Category</label>
      <select
        id="doc-category"
        value={category}
        onChange={(e) => setCategory(e.target.value)}
      >
        {CATEGORY_OPTIONS.map((o) => (
          <option key={o.value} value={o.value}>
            {o.label}
          </option>
        ))}
      </select>
      <label htmlFor="doc-file">File (PDF or image)</label>
      <input
        id="doc-file"
        type="file"
        required
        onChange={(e) => setFile(e.target.files?.[0] ?? null)}
      />
      <div className="btn-row">
        <button className="btn" type="submit" disabled={busy}>
          {busy ? "Uploading…" : "Upload to the vault"}
        </button>
      </div>
      <p className="small muted">
        Files live in a private bucket — owners only ever get a signed,
        expiring link, and only for documents you publish.
      </p>
    </form>
  );
}
