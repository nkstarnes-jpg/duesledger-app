import { NextResponse } from "next/server";
import { createClient } from "@/lib/supabase/server";
import { createServiceClient } from "@/lib/supabase/service";

// Download a vault file. The documents row is read with the caller's own
// client, so RLS decides who may even learn the storage key: board
// members see every document; owners see only published ones. The file
// itself is served through a short-lived signed URL minted with the
// service client — the bucket stays private either way.
export async function GET(
  request: Request,
  { params }: { params: Promise<{ associationId: string; documentId: string }> },
) {
  const { associationId, documentId } = await params;
  const { origin } = new URL(request.url);

  const supabase = await createClient();
  const { data: doc } = await supabase
    .from("documents")
    .select("storage_key, file_name")
    .eq("id", documentId)
    .eq("association_id", associationId)
    .maybeSingle();

  if (!doc?.storage_key) {
    return NextResponse.redirect(
      `${origin}/a/${associationId}/documents?error=` +
        encodeURIComponent("That document has no file, or you cannot see it."),
    );
  }

  const service = createServiceClient();
  const { data, error } = await service.storage
    .from("documents")
    .createSignedUrl(doc.storage_key, 300, {
      download: doc.file_name ?? true,
    });
  if (error || !data?.signedUrl) {
    return NextResponse.redirect(
      `${origin}/a/${associationId}/documents?error=` +
        encodeURIComponent("Could not prepare the download. Try again."),
    );
  }

  return NextResponse.redirect(data.signedUrl);
}
