"use server";

import { revalidatePath } from "next/cache";
import { redirect } from "next/navigation";
import { createClient } from "@/lib/supabase/server";
import { getBoardMembership } from "@/lib/associations";

async function requireBoard(associationId: string) {
  const membership = await getBoardMembership(associationId);
  if (!membership) {
    redirect(
      `/a/${associationId}/roster?error=` +
        encodeURIComponent("Only board members can change the roster."),
    );
  }
  return membership;
}

function back(associationId: string, message: string): never {
  redirect(
    `/a/${associationId}/roster?error=` + encodeURIComponent(message),
  );
}

export async function addUnit(associationId: string, formData: FormData) {
  await requireBoard(associationId);
  const unitLabel = String(formData.get("unit_label") ?? "").trim();
  const building = String(formData.get("building") ?? "").trim() || null;
  if (!unitLabel) back(associationId, "Unit label is required.");

  const supabase = await createClient();
  const { error } = await supabase.from("units").insert({
    association_id: associationId,
    unit_label: unitLabel,
    building,
  });
  if (error) back(associationId, error.message);

  revalidatePath(`/a/${associationId}/roster`);
  revalidatePath(`/a/${associationId}`);
}

export async function addOwner(associationId: string, formData: FormData) {
  await requireBoard(associationId);
  const unitId = String(formData.get("unit_id") ?? "");
  const displayName = String(formData.get("display_name") ?? "").trim();
  const start =
    String(formData.get("ownership_start") ?? "") ||
    new Date().toISOString().slice(0, 10);
  const replaceCurrent = formData.get("replace_current") === "on";
  if (!unitId || !displayName) {
    back(associationId, "Pick a unit and enter the owner's name.");
  }

  const supabase = await createClient();

  if (replaceCurrent) {
    // A sale/transfer: close the current owner's row the day the new
    // ownership starts. History is kept — the old row is never deleted.
    const { error: endError } = await supabase
      .from("owners")
      .update({ ownership_end: start })
      .eq("unit_id", unitId)
      .is("ownership_end", null);
    if (endError) back(associationId, endError.message);
  }

  const { error } = await supabase.from("owners").insert({
    association_id: associationId,
    unit_id: unitId,
    display_name: displayName,
    email: String(formData.get("email") ?? "").trim() || null,
    phone: String(formData.get("phone") ?? "").trim() || null,
    mailing_address:
      String(formData.get("mailing_address") ?? "").trim() || null,
    ownership_start: start,
  });
  if (error) back(associationId, error.message);

  revalidatePath(`/a/${associationId}/roster`);
}

export async function updateOwner(associationId: string, formData: FormData) {
  await requireBoard(associationId);
  const ownerId = String(formData.get("owner_id") ?? "");
  if (!ownerId) back(associationId, "Missing owner.");

  const supabase = await createClient();
  const { error } = await supabase
    .from("owners")
    .update({
      display_name: String(formData.get("display_name") ?? "").trim(),
      email: String(formData.get("email") ?? "").trim() || null,
      phone: String(formData.get("phone") ?? "").trim() || null,
      mailing_address:
        String(formData.get("mailing_address") ?? "").trim() || null,
    })
    .eq("id", ownerId)
    .eq("association_id", associationId);
  if (error) back(associationId, error.message);

  revalidatePath(`/a/${associationId}/roster`);
}

export async function endOwnership(
  associationId: string,
  formData: FormData,
) {
  await requireBoard(associationId);
  const ownerId = String(formData.get("owner_id") ?? "");
  const end =
    String(formData.get("ownership_end") ?? "") ||
    new Date().toISOString().slice(0, 10);
  if (!ownerId) back(associationId, "Missing owner.");

  const supabase = await createClient();
  const { error } = await supabase
    .from("owners")
    .update({ ownership_end: end })
    .eq("id", ownerId)
    .eq("association_id", associationId)
    .is("ownership_end", null);
  if (error) back(associationId, error.message);

  revalidatePath(`/a/${associationId}/roster`);
}
