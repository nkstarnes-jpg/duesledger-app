"use server";

import { revalidatePath } from "next/cache";
import { redirect } from "next/navigation";
import { createClient } from "@/lib/supabase/server";
import { getBoardMembership } from "@/lib/associations";

async function requireBoard(associationId: string) {
  const membership = await getBoardMembership(associationId);
  if (!membership) {
    redirect(
      `/a/${associationId}/announcements?error=` +
        encodeURIComponent("Only board members can post announcements."),
    );
  }
  return membership;
}

function back(associationId: string, message: string): never {
  redirect(
    `/a/${associationId}/announcements?error=` + encodeURIComponent(message),
  );
}

function done(associationId: string, message: string): never {
  redirect(
    `/a/${associationId}/announcements?notice=` + encodeURIComponent(message),
  );
}

// Announcements are one-way by design: the board posts, owners read.
// There is deliberately no reply path anywhere in the app.
export async function createAnnouncement(
  associationId: string,
  formData: FormData,
) {
  await requireBoard(associationId);
  const title = String(formData.get("title") ?? "").trim();
  const body = String(formData.get("body") ?? "").trim();
  if (!title) back(associationId, "Give the announcement a title.");

  const supabase = await createClient();
  const {
    data: { user },
  } = await supabase.auth.getUser();
  const { error } = await supabase.from("announcements").insert({
    association_id: associationId,
    title,
    body,
    created_by_user_id: user?.id ?? null,
  });
  if (error) back(associationId, error.message);
  revalidatePath(`/a/${associationId}/announcements`);
  revalidatePath(`/a/${associationId}/portal`);
  done(associationId, "Announcement posted to the owner portal.");
}

export async function deleteAnnouncement(
  associationId: string,
  formData: FormData,
) {
  await requireBoard(associationId);
  const announcementId = String(formData.get("announcement_id") ?? "");
  if (!announcementId) back(associationId, "Missing announcement.");
  const supabase = await createClient();
  const { error } = await supabase
    .from("announcements")
    .delete()
    .eq("association_id", associationId)
    .eq("id", announcementId);
  if (error) back(associationId, error.message);
  revalidatePath(`/a/${associationId}/announcements`);
  revalidatePath(`/a/${associationId}/portal`);
  done(associationId, "Announcement removed.");
}
