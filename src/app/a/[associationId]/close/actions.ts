"use server";

import { redirect } from "next/navigation";
import { createClient } from "@/lib/supabase/server";
import { createServiceClient } from "@/lib/supabase/service";
import { getBoardMembership } from "@/lib/associations";

function back(associationId: string, message: string): never {
  redirect(
    `/a/${associationId}/close?error=` + encodeURIComponent(message),
  );
}

// Close the association for good. The order matters:
//   1. Board check + the typed legal name must match what is on file
//      (checked here for a clean error, and again inside the RPC).
//   2. The export gate: the form only submits after the board member
//      confirms they downloaded the final export.
//   3. Storage cleanup: vault files are removed with the service
//      client (SQL cannot reach storage). Best effort — a file that
//      fails to delete is orphaned in a private bucket, never exposed.
//   4. close_association RPC: one transaction that generates the final
//      handover export from the live books, writes the closure
//      tombstone, sets the transaction-local closing flag (the one
//      narrow exception the safeguard triggers honor), deletes the
//      association, and lets the cascade take every child row with it.
//      The triggers are never disabled, from here or anywhere else.
export async function closeAssociation(
  associationId: string,
  formData: FormData,
) {
  const membership = await getBoardMembership(associationId);
  if (!membership) {
    redirect(
      `/a/${associationId}/close?error=` +
        encodeURIComponent("Only board members can close an association."),
    );
  }

  const confirmation = String(formData.get("confirmation_name") ?? "").trim();
  const exportDownloaded = formData.get("export_downloaded") === "on";
  if (!exportDownloaded) {
    back(
      associationId,
      "Download the final export first — after closing, this data is gone.",
    );
  }
  if (!confirmation) back(associationId, "Type the legal name to confirm.");

  const supabase = await createClient();
  const { data: association } = await supabase
    .from("associations")
    .select("legal_name")
    .eq("id", associationId)
    .maybeSingle();
  if (!association) back(associationId, "Association not found.");
  if (confirmation !== association.legal_name) {
    back(
      associationId,
      "That does not match the association's legal name on file. Type it exactly.",
    );
  }

  // Step 3: remove the vault files (best effort).
  try {
    const service = createServiceClient();
    const { data: objects } = await service.storage
      .from("documents")
      .list(associationId, { limit: 1000 });
    if (objects && objects.length > 0) {
      // Objects live one folder per document: {assoc}/{doc}/{file}.
      const keys: string[] = [];
      for (const folder of objects) {
        const { data: files } = await service.storage
          .from("documents")
          .list(`${associationId}/${folder.name}`, { limit: 1000 });
        for (const f of files ?? []) {
          keys.push(`${associationId}/${folder.name}/${f.name}`);
        }
      }
      if (keys.length > 0) {
        await service.storage.from("documents").remove(keys);
      }
    }
  } catch {
    // Best effort only — the database close below is the point of no
    // return, and leftover files sit in a private bucket.
  }

  // Step 4: the guarded close itself.
  const { error } = await supabase.rpc("close_association", {
    p_association_id: associationId,
    p_confirmation_name: confirmation,
  });
  if (error) back(associationId, error.message);

  redirect("/");
}
