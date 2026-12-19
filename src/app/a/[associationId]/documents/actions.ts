"use server";

import { revalidatePath } from "next/cache";
import { redirect } from "next/navigation";
import { createClient } from "@/lib/supabase/server";
import { createServiceClient } from "@/lib/supabase/service";
import { getBoardMembership } from "@/lib/associations";
import type { DocumentCategory } from "@/lib/types";

const CATEGORIES: DocumentCategory[] = [
  "declaration",
  "bylaws",
  "rules",
  "budget",
  "financial_report",
  "minutes",
  "agenda",
  "notice",
  "insurance",
  "contract",
  "reserve_study",
  "inspection_report",
  "resale_packet",
  "other",
];

async function requireBoard(associationId: string) {
  const membership = await getBoardMembership(associationId);
  if (!membership) {
    redirect(
      `/a/${associationId}/documents?error=` +
        encodeURIComponent("Only board members can manage documents."),
    );
  }
  return membership;
}

function back(associationId: string, message: string): never {
  redirect(
    `/a/${associationId}/documents?error=` + encodeURIComponent(message),
  );
}

// Success leaves by redirect (the pattern every other list-feeding
// action in the app uses): the redirect forces a brand-new server
// render, so the vault list below always re-reads. Returning in place
// after revalidatePath left the pre-action list on screen until a
// manual reload (Dec 19 shakedown).
function done(associationId: string, message: string): never {
  redirect(
    `/a/${associationId}/documents?notice=` + encodeURIComponent(message),
  );
}

// Step 1 of an upload: create the documents row (board-only by RLS) and
// hand back the storage key the browser uploads to. The key embeds the
// document id, and the storage policies tie the object to this row.
export async function createDocumentRecord(
  associationId: string,
  input: { title: string; category: string; fileName: string },
): Promise<{ documentId: string; storageKey: string } | { error: string }> {
  const membership = await getBoardMembership(associationId);
  if (!membership) return { error: "Only board members can add documents." };

  const title = input.title.trim();
  const fileName = input.fileName.trim();
  if (!title) return { error: "Give the document a title." };
  if (!fileName) return { error: "Pick a file to upload." };
  if (!CATEGORIES.includes(input.category as DocumentCategory)) {
    return { error: "Pick a category." };
  }

  const supabase = await createClient();
  const {
    data: { user },
  } = await supabase.auth.getUser();

  const { data, error } = await supabase
    .from("documents")
    .insert({
      association_id: associationId,
      category: input.category,
      title,
      visibility: "board_only",
      uploaded_by_user_id: user?.id ?? null,
    })
    .select("id")
    .single();
  if (error || !data) {
    return { error: error?.message ?? "Could not create the document." };
  }

  const safeName = fileName.replace(/[^\w.\- ]+/g, "_");
  const storageKey = `${associationId}/${data.id}/${safeName}`;
  return { documentId: data.id as string, storageKey };
}

// Step 2: the browser uploaded the file; stamp the row with the key and
// file metadata. Until this runs, the row exists but has no file.
export async function finalizeDocumentUpload(
  associationId: string,
  input: {
    documentId: string;
    storageKey: string;
    fileName: string;
    contentType: string | null;
    sizeBytes: number;
  },
): Promise<{ ok: true } | { error: string }> {
  const membership = await getBoardMembership(associationId);
  if (!membership) return { error: "Only board members can add documents." };
  if (!input.storageKey.startsWith(`${associationId}/${input.documentId}/`)) {
    return { error: "Upload key does not match this document." };
  }

  const supabase = await createClient();
  const { error } = await supabase
    .from("documents")
    .update({
      storage_key: input.storageKey,
      file_name: input.fileName,
      content_type: input.contentType,
      size_bytes: input.sizeBytes,
    })
    .eq("id", input.documentId)
    .eq("association_id", associationId);
  if (error) return { error: error.message };

  revalidatePath(`/a/${associationId}/documents`);
  revalidatePath(`/a/${associationId}/pay`);
  return { ok: true };
}

// Publishing to owners goes through the RPC: it refuses unless the
// board member attests the document was reviewed and redacted
// (DATA_MODEL §10), and stamps who attested and when.
export async function setDocumentVisibility(
  associationId: string,
  formData: FormData,
) {
  await requireBoard(associationId);
  const documentId = String(formData.get("document_id") ?? "");
  const visibility = String(formData.get("visibility") ?? "");
  const attested = formData.get("redaction_attested") === "on";
  if (!documentId || !["board_only", "owners"].includes(visibility)) {
    back(associationId, "Missing document or visibility.");
  }

  const supabase = await createClient();
  const { error } = await supabase.rpc("set_document_visibility", {
    p_document_id: documentId,
    p_visibility: visibility,
    p_redaction_attested: attested,
  });
  if (error) back(associationId, error.message);

  revalidatePath(`/a/${associationId}/documents`);
  revalidatePath(`/a/${associationId}/pay`);
  done(
    associationId,
    visibility === "owners"
      ? "Document published to owners."
      : "Document is board-only again.",
  );
}

// Remove a document: storage object first (service client; the row is
// the record of what existed), then the row itself.
export async function deleteDocument(associationId: string, formData: FormData) {
  await requireBoard(associationId);
  const documentId = String(formData.get("document_id") ?? "");
  if (!documentId) back(associationId, "Missing document.");

  const supabase = await createClient();
  const { data: doc } = await supabase
    .from("documents")
    .select("storage_key")
    .eq("id", documentId)
    .eq("association_id", associationId)
    .maybeSingle();

  if (doc?.storage_key) {
    const service = createServiceClient();
    await service.storage.from("documents").remove([doc.storage_key]);
  }

  const { error } = await supabase
    .from("documents")
    .delete()
    .eq("id", documentId)
    .eq("association_id", associationId);
  if (error) back(associationId, error.message);

  revalidatePath(`/a/${associationId}/documents`);
  revalidatePath(`/a/${associationId}/pay`);
  done(associationId, "Document deleted.");
}
