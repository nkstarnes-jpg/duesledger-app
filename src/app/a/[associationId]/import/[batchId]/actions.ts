"use server";

import { revalidatePath } from "next/cache";
import { redirect } from "next/navigation";
import { createClient } from "@/lib/supabase/server";
import { getBoardMembership } from "@/lib/associations";

function batchPath(associationId: string, batchId: string, error?: string) {
  const base = `/a/${associationId}/import/${batchId}`;
  return error ? `${base}?error=${encodeURIComponent(error)}` : base;
}

/**
 * Step 1 of the gate: a board member attests the staged rows are correct.
 * This writes the sign-off fields and flips the batch to 'signed_off'.
 * It creates NO units, owners, or ledger entries.
 */
export async function signOffBatch(
  associationId: string,
  batchId: string,
  formData: FormData,
) {
  const board = await getBoardMembership(associationId);
  if (!board) {
    redirect(batchPath(associationId, batchId, "Only board members can sign off an import."));
  }
  if (formData.get("attest") !== "on") {
    redirect(
      batchPath(
        associationId,
        batchId,
        "Please tick the attestation box — sign-off means you have checked these rows and balances.",
      ),
    );
  }

  const supabase = await createClient();
  const {
    data: { user },
  } = await supabase.auth.getUser();

  const { data: batch } = await supabase
    .from("import_batches")
    .select("status, error_rows")
    .eq("id", batchId)
    .eq("association_id", associationId)
    .maybeSingle();

  if (!batch) {
    redirect(batchPath(associationId, batchId, "Batch not found."));
  }
  if (batch.status !== "in_review") {
    redirect(
      batchPath(associationId, batchId, `This batch is already ${batch.status.replace("_", " ")}.`),
    );
  }
  if (batch.error_rows > 0) {
    redirect(
      batchPath(
        associationId,
        batchId,
        "This batch has error rows and cannot be signed off. Reject it, fix the CSV, and upload a corrected file.",
      ),
    );
  }

  const { error } = await supabase
    .from("import_batches")
    .update({
      status: "signed_off",
      treasurer_signoff_at: new Date().toISOString(),
      signed_off_by_user_id: user?.id ?? null,
    })
    .eq("id", batchId)
    .eq("association_id", associationId)
    .eq("status", "in_review");

  if (error) {
    redirect(batchPath(associationId, batchId, error.message));
  }

  revalidatePath(batchPath(associationId, batchId));
  redirect(batchPath(associationId, batchId));
}

/**
 * Step 2 of the gate: commit. All real work happens inside the
 * commit_import_batch RPC, which re-checks board membership, the
 * 'signed_off' status, and the zero-error rule in the database itself.
 */
export async function commitBatch(associationId: string, batchId: string) {
  const board = await getBoardMembership(associationId);
  if (!board) {
    redirect(batchPath(associationId, batchId, "Only board members can commit an import."));
  }

  const supabase = await createClient();
  const { error } = await supabase.rpc("commit_import_batch", {
    p_batch_id: batchId,
  });

  if (error) {
    redirect(batchPath(associationId, batchId, error.message));
  }

  revalidatePath(`/a/${associationId}`);
  revalidatePath(`/a/${associationId}/roster`);
  revalidatePath(batchPath(associationId, batchId));
  redirect(batchPath(associationId, batchId));
}

export async function rejectBatch(associationId: string, batchId: string) {
  const board = await getBoardMembership(associationId);
  if (!board) {
    redirect(batchPath(associationId, batchId, "Only board members can reject an import."));
  }

  const supabase = await createClient();
  const { error } = await supabase
    .from("import_batches")
    .update({ status: "rejected" })
    .eq("id", batchId)
    .eq("association_id", associationId)
    .in("status", ["in_review", "signed_off"]);

  if (error) {
    redirect(batchPath(associationId, batchId, error.message));
  }

  revalidatePath(`/a/${associationId}/import`);
  redirect(`/a/${associationId}/import`);
}
