"use server";

import { revalidatePath } from "next/cache";
import { redirect } from "next/navigation";
import { createClient } from "@/lib/supabase/server";
import { getBoardMembership } from "@/lib/associations";

async function requireBoard(associationId: string) {
  const membership = await getBoardMembership(associationId);
  if (!membership) {
    redirect(
      `/a/${associationId}/votes?error=` +
        encodeURIComponent("Only board members can run votes."),
    );
  }
  return membership;
}

function back(associationId: string, message: string): never {
  redirect(`/a/${associationId}/votes?error=` + encodeURIComponent(message));
}

function done(associationId: string, message: string): never {
  redirect(`/a/${associationId}/votes?notice=` + encodeURIComponent(message));
}

export async function createVote(associationId: string, formData: FormData) {
  const membership = await requireBoard(associationId);
  const question = String(formData.get("question") ?? "").trim();
  const description =
    String(formData.get("description") ?? "").trim() || null;
  const options = String(formData.get("options") ?? "")
    .split("\n")
    .map((o) => o.trim())
    .filter((o) => o.length > 0);
  const excludeDelinquent = formData.get("exclude_delinquent") === "on";
  const opensAt = String(formData.get("opens_at") ?? "");
  const closesAt = String(formData.get("closes_at") ?? "");

  if (!question) back(associationId, "The vote needs a question.");
  if (options.length < 2) {
    back(associationId, "Give owners at least two options, one per line.");
  }
  if (options.length > 10) {
    back(associationId, "Keep it to ten options or fewer.");
  }
  if (new Set(options).size !== options.length) {
    back(associationId, "Options must be distinct.");
  }

  const supabase = await createClient();
  const { error } = await supabase.from("votes").insert({
    association_id: associationId,
    question,
    description,
    options,
    status: "draft",
    opens_at: opensAt ? new Date(opensAt).toISOString() : null,
    closes_at: closesAt ? new Date(closesAt).toISOString() : null,
    exclude_delinquent: excludeDelinquent,
    created_by_user_id: membership.user_id,
  });
  if (error) back(associationId, error.message);

  revalidatePath(`/a/${associationId}/votes`);
  done(
    associationId,
    "Draft vote created. Open it below when you're ready for owners to vote.",
  );
}

export async function setVoteStatus(
  associationId: string,
  formData: FormData,
) {
  await requireBoard(associationId);
  const voteId = String(formData.get("vote_id") ?? "");
  const status = String(formData.get("status") ?? "");
  if (!voteId || !["open", "closed"].includes(status)) {
    back(associationId, "Missing vote or status.");
  }

  const supabase = await createClient();
  const patch: Record<string, unknown> = { status };
  if (status === "closed") patch.closed_at = new Date().toISOString();
  const { error } = await supabase
    .from("votes")
    .update(patch)
    .eq("id", voteId)
    .eq("association_id", associationId);
  if (error) back(associationId, error.message);

  revalidatePath(`/a/${associationId}/votes`);
  revalidatePath(`/a/${associationId}/pay`);
  done(
    associationId,
    status === "open"
      ? "The vote is open — owners can cast ballots now."
      : "The vote is closed and the results are final.",
  );
}

export async function deleteVote(associationId: string, formData: FormData) {
  await requireBoard(associationId);
  const voteId = String(formData.get("vote_id") ?? "");
  if (!voteId) back(associationId, "Missing vote.");

  const supabase = await createClient();
  // RLS only allows deleting drafts — a vote that has opened is the
  // association's record and stays.
  const { error } = await supabase
    .from("votes")
    .delete()
    .eq("id", voteId)
    .eq("association_id", associationId)
    .eq("status", "draft");
  if (error) back(associationId, error.message);

  revalidatePath(`/a/${associationId}/votes`);
  done(associationId, "Draft vote deleted.");
}
