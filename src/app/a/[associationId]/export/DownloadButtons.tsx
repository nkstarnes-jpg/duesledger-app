"use client";

import { useState } from "react";
import { usePathname, useRouter } from "next/navigation";
import { generateExport } from "./actions";
import type { ExportScope } from "@/lib/types";

// The two "fresh export" buttons. A click first creates the export
// (generateExport runs the RPC and the log row exists), then starts
// the ZIP download of that frozen export, then navigates to a fresh
// render of this page (notice in the URL) so the export log below
// re-reads with the new row in it.
export default function DownloadButtons({
  associationId,
}: {
  associationId: string;
}) {
  const router = useRouter();
  const pathname = usePathname();
  const [busy, setBusy] = useState<ExportScope | null>(null);
  const [error, setError] = useState<string | null>(null);

  async function onDownload(scope: ExportScope) {
    setBusy(scope);
    setError(null);
    const generated = await generateExport(associationId, scope);
    if ("error" in generated) {
      setBusy(null);
      setError(generated.error);
      return;
    }

    const anchor = document.createElement("a");
    anchor.href = `/a/${associationId}/export/download?export_id=${generated.exportId}`;
    anchor.download = "";
    document.body.appendChild(anchor);
    anchor.click();
    anchor.remove();

    setBusy(null);
    router.push(
      `${pathname}?notice=` +
        encodeURIComponent(
          "Export generated and downloading — it is in the log below.",
        ),
    );
  }

  return (
    <>
      <div className="btn-row">
        <button
          className="btn"
          type="button"
          disabled={busy !== null}
          onClick={() => onDownload("full")}
        >
          {busy === "full" ? "Preparing…" : "Full export (ZIP)"}
        </button>
        <button
          className="btn secondary"
          type="button"
          disabled={busy !== null}
          onClick={() => onDownload("treasurer_handover")}
        >
          {busy === "treasurer_handover"
            ? "Preparing…"
            : "Treasurer handover (ZIP)"}
        </button>
      </div>
      {error ? <div className="notice error">{error}</div> : null}
    </>
  );
}
