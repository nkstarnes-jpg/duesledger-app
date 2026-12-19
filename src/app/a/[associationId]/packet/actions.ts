"use server";

import { revalidatePath } from "next/cache";
import { redirect } from "next/navigation";
import { createClient } from "@/lib/supabase/server";
import { getBoardMembership } from "@/lib/associations";

export async function generatePacket(
  associationId: string,
  formData: FormData,
) {
  const membership = await getBoardMembership(associationId);
  if (!membership) {
    redirect(
      `/a/${associationId}/packet?error=` +
        encodeURIComponent("Only board members can generate a treasurer packet."),
    );
  }

  const kind = String(formData.get("kind") ?? "treasurer_packet");
  const from = String(formData.get("period_from") ?? "") || null;
  const to = String(formData.get("period_to") ?? "") || null;
  if (!["treasurer_packet", "handover_packet"].includes(kind)) {
    redirect(
      `/a/${associationId}/packet?error=` +
        encodeURIComponent("Pick a packet kind."),
    );
  }

  const supabase = await createClient();
  const { data, error } = await supabase.rpc("generate_treasurer_packet", {
    p_association_id: associationId,
    p_kind: kind,
    p_from: from,
    p_to: to,
  });
  if (error) {
    redirect(
      `/a/${associationId}/packet?error=` + encodeURIComponent(error.message),
    );
  }

  const result = data as { packet_id: string };
  revalidatePath(`/a/${associationId}/packet`);
  redirect(`/a/${associationId}/packet/${result.packet_id}`);
}
