"use server";

import { revalidatePath } from "next/cache";
import { redirect } from "next/navigation";
import { createClient } from "@/lib/supabase/server";
import { createServiceClient } from "@/lib/supabase/service";
import { getBoardMembership } from "@/lib/associations";

function backTo(
  associationId: string,
  step: number,
  key: "error" | "notice",
  message: string,
): never {
  redirect(
    `/a/${associationId}/setup?step=${step}&${key}=` +
      encodeURIComponent(message),
  );
}

async function requireBoard(associationId: string, step: number) {
  const membership = await getBoardMembership(associationId);
  if (!membership) {
    backTo(
      associationId,
      step,
      "error",
      "Only board members can set up the association.",
    );
  }
  return membership;
}

/**
 * Step 1: confirm or fix the association's name and city. The
 * authenticated role has no UPDATE policy on associations (Phase 1
 * design), so — exactly like the Payments actions — board membership
 * is verified first and the write goes through the service client.
 */
export async function updateAssociationDetails(
  associationId: string,
  formData: FormData,
) {
  await requireBoard(associationId, 1);

  const displayName = String(formData.get("display_name") ?? "").trim();
  const city = String(formData.get("city") ?? "").trim() || null;
  const state = String(formData.get("state") ?? "").trim() || null;
  if (!displayName) {
    backTo(associationId, 1, "error", "The association needs a name.");
  }

  const service = createServiceClient();
  const { error } = await service
    .from("associations")
    .update({ display_name: displayName, city, state })
    .eq("id", associationId);
  if (error) backTo(associationId, 1, "error", error.message);

  revalidatePath(`/a/${associationId}`);
  backTo(
    associationId,
    2,
    "notice",
    `Saved — this association shows as ${displayName}${city ? ` in ${city}` : ""}.`,
  );
}

/**
 * Step 2, the one-at-a-time path: add a single unit and its owner in
 * one tap. (The paste-a-list path lives in PasteRoster and goes
 * through the roster import, with its review and sign-off.)
 */
export async function addUnitWithOwner(
  associationId: string,
  formData: FormData,
) {
  await requireBoard(associationId, 2);

  const unitLabel = String(formData.get("unit_label") ?? "").trim();
  const ownerName = String(formData.get("owner_name") ?? "").trim();
  const email = String(formData.get("email") ?? "").trim() || null;
  if (!unitLabel) backTo(associationId, 2, "error", "Give the unit a label, like 12 or 4B.");
  if (!ownerName) backTo(associationId, 2, "error", "Add the owner's name.");

  const supabase = await createClient();
  const { data: unit, error: unitError } = await supabase
    .from("units")
    .insert({ association_id: associationId, unit_label: unitLabel })
    .select("id")
    .single();
  if (unitError || !unit) {
    backTo(associationId, 2, "error", unitError?.message ?? "Could not add that unit.");
  }

  const { error: ownerError } = await supabase.from("owners").insert({
    association_id: associationId,
    unit_id: unit.id,
    display_name: ownerName,
    email,
    ownership_start: new Date().toISOString().slice(0, 10),
  });
  if (ownerError) backTo(associationId, 2, "error", ownerError.message);

  revalidatePath(`/a/${associationId}/roster`);
  revalidatePath(`/a/${associationId}`);
  backTo(
    associationId,
    2,
    "notice",
    `Unit ${unitLabel} added — ${ownerName} is the owner.`,
  );
}
