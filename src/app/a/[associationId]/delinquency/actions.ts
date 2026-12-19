"use server";

import { revalidatePath } from "next/cache";
import { redirect } from "next/navigation";
import { createClient } from "@/lib/supabase/server";
import { getBoardMembership } from "@/lib/associations";
import { formatMoney } from "@/lib/format";

async function requireBoard(associationId: string) {
  const membership = await getBoardMembership(associationId);
  if (!membership) {
    redirect(
      `/a/${associationId}/delinquency?error=` +
        encodeURIComponent("Only board members can work delinquency."),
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
    `/a/${associationId}/delinquency?${key}=` + encodeURIComponent(message),
  );
}

export async function applyLateFees(associationId: string) {
  await requireBoard(associationId);
  const supabase = await createClient();
  const { data, error } = await supabase.rpc("apply_late_fees", {
    p_association_id: associationId,
  });
  if (error) back(associationId, "error", error.message);
  const r = data as { fees_posted: number; total_fees: number };
  revalidatePath(`/a/${associationId}/delinquency`);
  revalidatePath(`/a/${associationId}`);
  back(
    associationId,
    "notice",
    r.fees_posted === 0
      ? "No new late fees — every unpaid charge is either inside its grace period or already has its fee."
      : `Posted ${r.fees_posted} late fee(s), ${formatMoney(r.total_fees)} total, per the schedule's rule.`,
  );
}

export async function createReminderDraft(
  associationId: string,
  formData: FormData,
) {
  const membership = await requireBoard(associationId);
  const unitId = String(formData.get("unit_id") ?? "");
  const kind = String(formData.get("kind") ?? "payment_reminder");
  if (!unitId) back(associationId, "error", "Pick a unit.");
  if (!["payment_reminder", "late_fee_notice"].includes(kind)) {
    back(associationId, "error", "Pick a reminder kind.");
  }

  const supabase = await createClient();
  const { data: unit } = await supabase
    .from("units")
    .select("id, unit_label")
    .eq("id", unitId)
    .eq("association_id", associationId)
    .maybeSingle();
  if (!unit) back(associationId, "error", "Unit not found.");

  const { data: owner } = await supabase
    .from("owners")
    .select("id, display_name")
    .eq("unit_id", unitId)
    .is("ownership_end", null)
    .maybeSingle();

  const { data: ageing } = await supabase
    .from("unit_ageing")
    .select("total_outstanding, oldest_due_date")
    .eq("unit_id", unitId)
    .maybeSingle();
  const outstanding = ageing?.total_outstanding ?? 0;
  const oldest = ageing?.oldest_due_date ?? null;

  const { data: association } = await supabase
    .from("associations")
    .select("display_name")
    .eq("id", associationId)
    .maybeSingle();
  const assocName = association?.display_name ?? "your association";
  const ownerName = owner?.display_name ?? "neighbor";

  // Reminder copy is a friendly payment reminder — amounts and dates
  // only. DuesLedger drafts NOTHING that threatens legal action: no
  // lien language, no collections language, ever (product bright line).
  const subject = `A friendly reminder about your ${assocName} dues`;
  const body = [
    `Hi ${ownerName},`,
    ``,
    `This is a friendly reminder from the ${assocName} board that ${formatMoney(outstanding)} in dues for ${unit.unit_label} is currently past due${oldest ? ` (oldest charge due ${oldest})` : ""}.`,
    ``,
    `You can pay online from your DuesLedger pay page, or by check to the association. If you have already paid, please disregard this note — and thank you.`,
    ``,
    `If you are having trouble or think this amount is wrong, reply to this message and we will sort it out together.`,
    ``,
    `— The ${assocName} board`,
  ].join("\n");

  const { error } = await supabase.from("reminder_drafts").insert({
    association_id: associationId,
    unit_id: unitId,
    owner_id: owner?.id ?? null,
    kind,
    subject,
    body,
    created_by_user_id: membership.user_id,
  });
  if (error) back(associationId, "error", error.message);

  revalidatePath(`/a/${associationId}/delinquency`);
  back(
    associationId,
    "notice",
    "Draft created below. Review it, copy it into your own email, and mark it sent when you have sent it — DuesLedger does not send reminders for you.",
  );
}

export async function updateReminderDraft(
  associationId: string,
  formData: FormData,
) {
  await requireBoard(associationId);
  const draftId = String(formData.get("draft_id") ?? "");
  const subject = String(formData.get("subject") ?? "").trim();
  const body = String(formData.get("body") ?? "").trim();
  if (!draftId || !subject || !body) {
    back(associationId, "error", "Subject and body are both required.");
  }
  const supabase = await createClient();
  const { error } = await supabase
    .from("reminder_drafts")
    .update({ subject, body })
    .eq("id", draftId)
    .eq("association_id", associationId)
    .eq("status", "draft");
  if (error) back(associationId, "error", error.message);
  revalidatePath(`/a/${associationId}/delinquency`);
  back(associationId, "notice", "Draft updated.");
}

export async function setReminderDraftStatus(
  associationId: string,
  formData: FormData,
) {
  await requireBoard(associationId);
  const draftId = String(formData.get("draft_id") ?? "");
  const status = String(formData.get("status") ?? "");
  if (!draftId || !["sent", "discarded"].includes(status)) {
    back(associationId, "error", "Missing draft or action.");
  }
  const supabase = await createClient();
  const { error } = await supabase
    .from("reminder_drafts")
    .update({
      status,
      sent_at: status === "sent" ? new Date().toISOString() : null,
    })
    .eq("id", draftId)
    .eq("association_id", associationId);
  if (error) back(associationId, "error", error.message);
  revalidatePath(`/a/${associationId}/delinquency`);
  back(
    associationId,
    "notice",
    status === "sent" ? "Marked as sent." : "Draft discarded.",
  );
}
