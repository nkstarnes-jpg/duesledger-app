"use server";

import { revalidatePath } from "next/cache";
import { redirect } from "next/navigation";
import { createClient } from "@/lib/supabase/server";

function back(
  associationId: string,
  kind: "error" | "notice",
  message: string,
): never {
  // Ballots are cast from the Pay dues page now (the old My portal
  // page redirects there), so results land back on the pay page.
  redirect(
    `/a/${associationId}/pay?${kind}=` + encodeURIComponent(message),
  );
}

export async function castBallot(associationId: string, formData: FormData) {
  const voteId = String(formData.get("vote_id") ?? "");
  const unitId = String(formData.get("unit_id") ?? "");
  const choice = String(formData.get("choice") ?? "");
  if (!voteId || !unitId || !choice) {
    back(associationId, "error", "Pick one of the choices to cast your vote.");
  }

  const supabase = await createClient();
  // cast_ballot enforces everything server-side: the vote must be open,
  // the caller must be the unit's current owner, the choice must be one
  // of the options, and one unit gets exactly one ballot (the unique
  // constraint is the backstop).
  const { error } = await supabase.rpc("cast_ballot", {
    p_vote_id: voteId,
    p_unit_id: unitId,
    p_choice: choice,
  });
  if (error) back(associationId, "error", error.message);

  revalidatePath(`/a/${associationId}/pay`);
  back(associationId, "notice", "Your vote is recorded. Thank you.");
}
