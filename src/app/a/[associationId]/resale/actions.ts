"use server";

import { revalidatePath } from "next/cache";
import { redirect } from "next/navigation";
import { createClient } from "@/lib/supabase/server";
import { getBoardMembership } from "@/lib/associations";

async function requireBoard(associationId: string) {
  const membership = await getBoardMembership(associationId);
  if (!membership) {
    redirect(
      `/a/${associationId}/resale?error=` +
        encodeURIComponent("Only board members can manage resale packets."),
    );
  }
  return membership;
}

function back(associationId: string, message: string): never {
  redirect(`/a/${associationId}/resale?error=` + encodeURIComponent(message));
}

function notice(associationId: string, message: string): never {
  redirect(
    `/a/${associationId}/resale?notice=` + encodeURIComponent(message),
  );
}

// Intake: who asked, for which unit. The statutory clock (FL: 10
// business days) starts at the request and the due date is stamped
// by the RPC — nobody types a due date by hand.
export async function requestPacket(associationId: string, formData: FormData) {
  await requireBoard(associationId);
  const unitId = String(formData.get("unit_id") ?? "");
  const requestedBy = String(formData.get("requested_by") ?? "").trim();
  const contact = String(formData.get("requested_by_contact") ?? "").trim() || null;
  if (!unitId) back(associationId, "Pick the unit the packet is for.");
  if (!requestedBy) {
    back(associationId, "Say who requested it (seller, realtor, title company).");
  }

  const supabase = await createClient();
  const { error } = await supabase.rpc("request_resale_packet", {
    p_association_id: associationId,
    p_unit_id: unitId,
    p_requested_by: requestedBy,
    p_requested_by_contact: contact,
  });
  if (error) back(associationId, error.message);
  revalidatePath(`/a/${associationId}/resale`);
  notice(associationId, "Packet requested — the 10-business-day clock is running.");
}

// Generation freezes the snapshot from the live books. There is no
// regenerate: a corrected packet is a new request.
export async function generatePacket(
  associationId: string,
  formData: FormData,
) {
  await requireBoard(associationId);
  const packetId = String(formData.get("packet_id") ?? "");
  if (!packetId) back(associationId, "Missing packet.");
  const supabase = await createClient();
  const { error } = await supabase.rpc("generate_resale_packet", {
    p_packet_id: packetId,
  });
  if (error) back(associationId, error.message);
  revalidatePath(`/a/${associationId}/resale`);
  redirect(`/a/${associationId}/resale/${packetId}`);
}

export async function deliverPacket(
  associationId: string,
  formData: FormData,
) {
  await requireBoard(associationId);
  const packetId = String(formData.get("packet_id") ?? "");
  const deliveredTo = String(formData.get("delivered_to") ?? "").trim();
  if (!packetId) back(associationId, "Missing packet.");
  if (!deliveredTo) back(associationId, "Say who the packet was delivered to.");
  const supabase = await createClient();
  const { error } = await supabase.rpc("deliver_resale_packet", {
    p_packet_id: packetId,
    p_delivered_to: deliveredTo,
  });
  if (error) back(associationId, error.message);
  revalidatePath(`/a/${associationId}/resale`);
  revalidatePath(`/a/${associationId}/compliance`);
  notice(associationId, "Packet marked delivered — its calendar deadline is closed.");
}

export async function expirePacket(associationId: string, formData: FormData) {
  await requireBoard(associationId);
  const packetId = String(formData.get("packet_id") ?? "");
  if (!packetId) back(associationId, "Missing packet.");
  const supabase = await createClient();
  const { error } = await supabase.rpc("expire_resale_packet", {
    p_packet_id: packetId,
  });
  if (error) back(associationId, error.message);
  revalidatePath(`/a/${associationId}/resale`);
  notice(associationId, "Packet expired.");
}
