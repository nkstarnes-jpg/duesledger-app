"use server";

import { revalidatePath } from "next/cache";
import { redirect } from "next/navigation";
import { createClient } from "@/lib/supabase/server";
import { getBoardMembership } from "@/lib/associations";
import type { ProjectStatus } from "@/lib/types";

async function requireBoard(associationId: string) {
  const membership = await getBoardMembership(associationId);
  if (!membership) {
    redirect(
      `/a/${associationId}/projects?error=` +
        encodeURIComponent("Only board members can manage projects."),
    );
  }
  return membership;
}

function back(associationId: string, message: string): never {
  redirect(`/a/${associationId}/projects?error=` + encodeURIComponent(message));
}

const STATUSES: ProjectStatus[] = [
  "planned",
  "scheduled",
  "in_progress",
  "on_hold",
  "completed",
];

// Projects are plain rows under RLS (board writes, members read) —
// no RPC needed: there is no money and no invariant beyond the role
// check, which the policies enforce.
export async function createProject(associationId: string, formData: FormData) {
  const membership = await requireBoard(associationId);
  const title = String(formData.get("title") ?? "").trim();
  const status = String(formData.get("status") ?? "planned") as ProjectStatus;
  const scheduledDate = String(formData.get("scheduled_date") ?? "") || null;
  const note = String(formData.get("note") ?? "").trim();
  if (!title) back(associationId, "Give the project a title.");
  if (!STATUSES.includes(status)) back(associationId, "Pick a valid status.");

  const supabase = await createClient();
  const {
    data: { user },
  } = await supabase.auth.getUser();
  void membership;
  const { error } = await supabase.from("projects").insert({
    association_id: associationId,
    title,
    status,
    scheduled_date: scheduledDate,
    note,
    created_by_user_id: user?.id ?? null,
  });
  if (error) back(associationId, error.message);
  revalidatePath(`/a/${associationId}/projects`);
  revalidatePath(`/a/${associationId}/portal`);
  redirect(`/a/${associationId}/projects?notice=` + encodeURIComponent("Project added."));
}

export async function updateProject(associationId: string, formData: FormData) {
  await requireBoard(associationId);
  const projectId = String(formData.get("project_id") ?? "");
  const status = String(formData.get("status") ?? "") as ProjectStatus;
  const scheduledDate = String(formData.get("scheduled_date") ?? "") || null;
  const note = String(formData.get("note") ?? "").trim();
  if (!projectId) back(associationId, "Missing project.");
  if (!STATUSES.includes(status)) back(associationId, "Pick a valid status.");

  const supabase = await createClient();
  const { error } = await supabase
    .from("projects")
    .update({ status, scheduled_date: scheduledDate, note })
    .eq("association_id", associationId)
    .eq("id", projectId);
  if (error) back(associationId, error.message);
  revalidatePath(`/a/${associationId}/projects`);
  revalidatePath(`/a/${associationId}/portal`);
  redirect(`/a/${associationId}/projects?notice=` + encodeURIComponent("Project updated."));
}

export async function deleteProject(associationId: string, formData: FormData) {
  await requireBoard(associationId);
  const projectId = String(formData.get("project_id") ?? "");
  if (!projectId) back(associationId, "Missing project.");
  const supabase = await createClient();
  const { error } = await supabase
    .from("projects")
    .delete()
    .eq("association_id", associationId)
    .eq("id", projectId);
  if (error) back(associationId, error.message);
  revalidatePath(`/a/${associationId}/projects`);
  revalidatePath(`/a/${associationId}/portal`);
  redirect(`/a/${associationId}/projects?notice=` + encodeURIComponent("Project removed."));
}
