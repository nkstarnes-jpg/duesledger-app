"use server";

import { createClient } from "@/lib/supabase/server";
import { getBoardMembership } from "@/lib/associations";
import type { ExportScope } from "@/lib/types";

// Step 1 of a fresh export, split from the download itself: run
// generate_full_export so the exports row exists FIRST, then hand
// back its id. The client downloads the frozen file through
// /export/download?export_id=… (byte-for-byte the recorded payload)
// and refreshes the page, so the export log re-reads with the new
// row in it. The old flow — a plain download link that created the
// row inside the download request — never re-rendered the page, so
// the log kept showing "No exports generated yet" until a manual
// reload (Dec 19 shakedown).
export async function generateExport(
  associationId: string,
  scope: ExportScope,
): Promise<{ exportId: string } | { error: string }> {
  const membership = await getBoardMembership(associationId);
  if (!membership) {
    return { error: "Only board members can export association data." };
  }

  const supabase = await createClient();
  const { data: generated, error } = await supabase.rpc(
    "generate_full_export",
    { p_association_id: associationId, p_scope: scope },
  );
  if (error || !generated) {
    return { error: error?.message ?? "Could not generate the export." };
  }
  const exportId = (generated as { export_id?: string }).export_id;
  if (!exportId) {
    return { error: "Could not generate the export." };
  }
  return { exportId };
}
