import { NextResponse } from "next/server";
import { createClient } from "@/lib/supabase/server";
import { getBoardMembership } from "@/lib/associations";
import { exportPayloadToZip } from "@/lib/export-csv";
import type { AssociationExport, ExportScope } from "@/lib/types";

// The export download. Two modes:
//   ?scope=full|treasurer_handover — generate a fresh export from the
//     live books (generate_full_export freezes it on an exports row)
//     and stream the ZIP.
//   ?export_id=<id> — re-download a previously generated export
//     inside its download window, byte-for-byte the frozen payload.
// Either way the ZIP is built from the frozen payload, never from a
// second read of the books, so a re-download cannot drift.
export async function GET(
  request: Request,
  { params }: { params: Promise<{ associationId: string }> },
) {
  const { associationId } = await params;

  const membership = await getBoardMembership(associationId);
  if (!membership) {
    return NextResponse.json(
      { error: "Only board members can export association data." },
      { status: 403 },
    );
  }

  const url = new URL(request.url);
  const exportId = url.searchParams.get("export_id");
  const scopeParam = url.searchParams.get("scope");
  const supabase = await createClient();

  let row: AssociationExport | null = null;

  if (exportId) {
    const { data } = await supabase
      .from("exports")
      .select(
        "id, association_id, requested_by_user_id, scope, format, payload, generated_at, download_expires_at",
      )
      .eq("association_id", associationId)
      .eq("id", exportId)
      .maybeSingle();
    row = (data as unknown as AssociationExport | null) ?? null;
    if (!row) {
      return NextResponse.json(
        { error: "That export could not be found." },
        { status: 404 },
      );
    }
    if (new Date(row.download_expires_at).getTime() < Date.now()) {
      return NextResponse.json(
        { error: "That export's download window has closed — generate a fresh one." },
        { status: 410 },
      );
    }
  } else {
    const scope: ExportScope =
      scopeParam === "treasurer_handover" ? "treasurer_handover" : "full";
    const { data: generated, error } = await supabase.rpc(
      "generate_full_export",
      { p_association_id: associationId, p_scope: scope },
    );
    if (error || !generated) {
      return NextResponse.json(
        { error: error?.message ?? "Could not generate the export." },
        { status: 500 },
      );
    }
    const newId = (generated as { export_id?: string }).export_id;
    const { data } = await supabase
      .from("exports")
      .select(
        "id, association_id, requested_by_user_id, scope, format, payload, generated_at, download_expires_at",
      )
      .eq("association_id", associationId)
      .eq("id", newId ?? "")
      .maybeSingle();
    row = (data as unknown as AssociationExport | null) ?? null;
    if (!row) {
      return NextResponse.json(
        { error: "The export was generated but could not be read back." },
        { status: 500 },
      );
    }
  }

  const zip = exportPayloadToZip(row.payload);
  const stamp = row.generated_at.slice(0, 10);
  return new NextResponse(Buffer.from(zip), {
    headers: {
      "Content-Type": "application/zip",
      "Content-Disposition": `attachment; filename="duesledger-export-${associationId}-${stamp}.zip"`,
    },
  });
}
