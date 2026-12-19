"use server";

import { revalidatePath } from "next/cache";
import { redirect } from "next/navigation";
import { createClient } from "@/lib/supabase/server";
import { getBoardMembership } from "@/lib/associations";

async function requireBoard(associationId: string) {
  const membership = await getBoardMembership(associationId);
  if (!membership) {
    redirect(
      `/a/${associationId}/compliance?error=` +
        encodeURIComponent("Only board members can manage the calendar."),
    );
  }
  return membership;
}

function back(
  associationId: string,
  key: "error" | "notice",
  message: string,
): never {
  redirect(
    `/a/${associationId}/compliance?${key}=` + encodeURIComponent(message),
  );
}

// Re-derive the calendar from the association's facts. Idempotent:
// the engine upserts by source, so running it twice changes nothing.
export async function syncDeadlines(associationId: string) {
  await requireBoard(associationId);
  const supabase = await createClient();
  const { error } = await supabase.rpc("sync_compliance_deadlines", {
    p_association_id: associationId,
  });
  if (error) back(associationId, "error", error.message);
  revalidatePath(`/a/${associationId}/compliance`);
  back(associationId, "notice", "Calendar synced from the association's facts.");
}

// The board attests the building facts. The story count alone seeds
// nothing — the SIRS and milestone items appear only when the board
// also verifies the count, and disappear again if verification is
// cleared (the engine enforces this at the next sync).
export async function saveBuildingFacts(
  associationId: string,
  formData: FormData,
) {
  await requireBoard(associationId);
  const storiesRaw = String(formData.get("stories") ?? "").trim();
  const stories = storiesRaw === "" ? null : Number(storiesRaw);
  if (stories !== null && (!Number.isInteger(stories) || stories < 0)) {
    back(associationId, "error", "Story count must be a whole number.");
  }
  const verified = formData.get("verified") === "on";
  const milestone = String(formData.get("milestone_due") ?? "") || null;

  const supabase = await createClient();
  const { error } = await supabase.rpc("set_building_facts", {
    p_association_id: associationId,
    p_stories: stories,
    p_verified: verified,
    p_milestone_due: milestone,
  });
  if (error) back(associationId, "error", error.message);

  // Re-derive immediately so the board sees the gate open or close.
  // Same checked pattern as the manual sync above: a failed sync is
  // surfaced, never swallowed — a silently ignored result here is
  // what left saved facts off the calendar until someone clicked
  // "Sync from facts" by hand.
  const { error: syncError } = await supabase.rpc(
    "sync_compliance_deadlines",
    {
      p_association_id: associationId,
    },
  );
  if (syncError) back(associationId, "error", syncError.message);
  revalidatePath(`/a/${associationId}/compliance`);
  back(associationId, "notice", "Building facts saved and the calendar re-synced.");
}

// A board-entered deadline: the date AND where it came from. The RPC
// refuses a deadline without a source — a date with no provenance is
// a claim, and claims are not the product.
export async function addDeadline(associationId: string, formData: FormData) {
  await requireBoard(associationId);
  const type = String(formData.get("deadline_type") ?? "");
  const dueDate = String(formData.get("due_date") ?? "");
  const source = String(formData.get("source") ?? "").trim();
  if (!type) back(associationId, "error", "Pick the kind of deadline.");
  if (!dueDate) back(associationId, "error", "Pick the due date.");
  if (!source) {
    back(
      associationId,
      "error",
      "Say where this date comes from (bylaws, policy, contract…).",
    );
  }

  const supabase = await createClient();
  const { error } = await supabase.rpc("create_compliance_deadline", {
    p_association_id: associationId,
    p_deadline_type: type,
    p_due_date: dueDate,
    p_source: source,
  });
  if (error) back(associationId, "error", error.message);
  revalidatePath(`/a/${associationId}/compliance`);
  back(associationId, "notice", "Deadline added.");
}

export async function completeDeadline(
  associationId: string,
  formData: FormData,
) {
  await requireBoard(associationId);
  const deadlineId = String(formData.get("deadline_id") ?? "");
  if (!deadlineId) back(associationId, "error", "Missing deadline.");
  const supabase = await createClient();
  const { error } = await supabase.rpc("complete_compliance_deadline", {
    p_deadline_id: deadlineId,
  });
  if (error) back(associationId, "error", error.message);
  revalidatePath(`/a/${associationId}/compliance`);
  back(associationId, "notice", "Marked done.");
}

export async function deleteDeadline(
  associationId: string,
  formData: FormData,
) {
  await requireBoard(associationId);
  const deadlineId = String(formData.get("deadline_id") ?? "");
  if (!deadlineId) back(associationId, "error", "Missing deadline.");
  const supabase = await createClient();
  const { error } = await supabase.rpc("delete_compliance_deadline", {
    p_deadline_id: deadlineId,
  });
  if (error) back(associationId, "error", error.message);
  revalidatePath(`/a/${associationId}/compliance`);
  back(associationId, "notice", "Deadline removed.");
}

// Generate the 90/30/7-day reminder queue entries that are due. One
// send per deadline per threshold, ever — the engine dedupes.
export async function generateReminders(associationId: string) {
  await requireBoard(associationId);
  const supabase = await createClient();
  const { data, error } = await supabase.rpc("generate_deadline_reminders", {
    p_association_id: associationId,
  });
  if (error) back(associationId, "error", error.message);
  const count = (data as { generated_count?: number })?.generated_count ?? 0;
  revalidatePath(`/a/${associationId}/compliance`);
  back(
    associationId,
    "notice",
    count === 0
      ? "No new reminders were due."
      : `${count} reminder${count === 1 ? "" : "s"} queued for the board.`,
  );
}
